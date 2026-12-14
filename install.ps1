#Requires -Version 5.1
# Install Nadi. Two ways to run it:
#   .\install.ps1 [--no-link] [--no-service] [doctor options]   in an extracted or cloned Nadi folder
#   irm <url of this file> | iex                 downloads Nadi first
# Variables for the second way (or options, when you run this file from outside a Nadi folder):
#   NADI_CHANNEL      --channel  stable (newest release, the default) or main
#   NADI_INSTALL_DIR  --dir      where to install (default %LOCALAPPDATA%\Nadi\app)
#   NADI_REPO_URL     --repo     Git repository to install from
#                     --data     Nadi data folder, if not the default one
#                     --port    local HTTP port, if not the default one
#                     --no-link  do not create the nadi command or add it to your PATH
#                     --no-service  skip the start-at-login question
# The outer block keeps functions and settings out of the PowerShell session that runs `iex`.
& {
    $ErrorActionPreference = 'Stop'
    $mark = 'REM Managed by Nadi installer'
    $nodeHelp = 'Install Node.js 22.19 or newer with npm from https://nodejs.org/download, then reopen PowerShell and rerun the installer.'

    # A native command does not stop the script when it fails.
    function Confirm-Success([string]$what) {
        if ($LASTEXITCODE -ne 0) {
            throw "$what failed (exit $LASTEXITCODE)."
        }
    }

    # A literal that is safe to paste. PowerShell also ends a string at a curly single quote.
    function Format-Literal([string]$text) {
        "'" + ($text -replace "['\u2018-\u201B]", '$0$0') + "'"
    }

    # Add a folder to the user's PATH in the registry, without expanding the variables already in it.
    function Add-UserPath([string]$folder) {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        try {
            $current = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
            if (($current -split ';') -notcontains $folder) {
                $value = (@($folder) + @($current -split ';' | Where-Object { $_ })) -join ';'
                $key.SetValue('Path', $value, 'ExpandString')
                # Writing any variable this way tells Windows that the environment changed.
                [Environment]::SetEnvironmentVariable('NADI_INSTALLER_REFRESH', $null, 'User')
            }
        } finally {
            $key.Dispose()
        }
        if (($env:Path -split ';') -notcontains $folder) {
            $env:Path = "$folder;$env:Path"
        }
    }

    # Create nadi.cmd for a checkout. A problem here never fails the installation.
    function Install-Command([string]$checkout) {
        $entry = Join-Path $checkout 'bin\nadi.js'
        $manual = "Run Nadi with: node $(Format-Literal $entry)"
        if (-not $env:LOCALAPPDATA) {
            return
        }
        try {
            $bin = Join-Path $env:LOCALAPPDATA 'Nadi\bin'
            $shim = Join-Path $bin 'nadi.cmd'
            if ((Test-Path -LiteralPath $shim) -and
                @(Get-Content -LiteralPath $shim -ErrorAction SilentlyContinue) -cnotcontains $mark) {
                Write-Host "Kept ${shim}: it is not from this installer. $manual"
                return
            }
            $null = New-Item -ItemType Directory -Force -Path $bin
            # cmd.exe reads a percent sign as a variable, and the file in the console's OEM code page. The
            # user's own folder goes in as a variable, since that page may lack a letter of their name.
            $target = $entry.Replace('%', '%%')
            if ($env:USERPROFILE -and $entry.StartsWith("$env:USERPROFILE\", 'OrdinalIgnoreCase')) {
                $target = '%USERPROFILE%' + $entry.Substring($env:USERPROFILE.Length).Replace('%', '%%')
            }
            Set-Content -LiteralPath $shim -Encoding Oem -Value '@echo off', $mark, "node `"$target`" %*"
            Write-Host "The nadi command is $shim and runs $checkout"
            # Look before changing PATH: the new folder goes first there and would hide another nadi.
            $found = Get-Command nadi -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found -and $found.Source -ne $shim) {
                Write-Host "Another nadi is already on your PATH, which was not changed: $($found.Source). Run this one with: & $(Format-Literal $shim)"
            } else {
                Add-UserPath $bin
            }
        } catch {
            Write-Host "Could not set up the nadi command: $($_.Exception.Message) $manual"
        }
    }

    # Doctor also accepts report flags and the short -p spelling; the service takes only data and port.
    function Get-ServiceInstallOptions([string[]]$doctorOptions) {
        for ($i = 0; $i -lt $doctorOptions.Count; $i++) {
            $option = $doctorOptions[$i]
            if ($option.StartsWith('-p')) {
                $option = $option -creplace '^-p(.+)$', '--port=$1' -creplace '^-p$', '--port'
            }
            if ($option -cin '--data', '--port') {
                $option
                $doctorOptions[++$i]
            } elseif ($option -cmatch '^(--data|--port)=(.*)$') {
                $Matches[1]
                $Matches[2]
            }
        }
    }

    function Complete-Install($nodeSource, $entryPath, $checkoutDir, $link, $serviceOptOut, [string[]]$serviceInstallOptions) {
        # Read native status explicitly, including in PowerShell 7 hosts configured to throw on nonzero results.
        $PSNativeCommandUseErrorActionPreference = $false
        if ($link) {
            Install-Command $checkoutDir
        }

        $portIndex = [Array]::LastIndexOf(@($serviceInstallOptions), '--port')
        $port = if ($portIndex -ge 0) { $serviceInstallOptions[$portIndex + 1] }
        elseif ($env:NADI_PORT) { $env:NADI_PORT }
        elseif ($env:PI_POCKET_PORT) { $env:PI_POCKET_PORT }
        else { '8787' }
        $command = "& $(Format-Literal $nodeSource) $(Format-Literal $entryPath)"
        $launchArgs = ($serviceInstallOptions | ForEach-Object { ' ' + (Format-Literal $_) }) -join ''
        $inCheckout = "Set-Location -LiteralPath $(Format-Literal $checkoutDir); $command"
        $foreground = "$inCheckout --access local$launchArgs"
        $answer = ''
        try {
            if (-not $serviceOptOut -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
                $answer = Read-Host 'Start Nadi automatically at login? [y/N]'
            }
        } catch {
            # Some hosts have no usable prompt even when the process appears interactive.
        }

        if (('' + $answer).Trim() -notin 'y', 'yes') {
            Write-Host "Start in this terminal: $foreground"
            Write-Host "To register for next login: $inCheckout service install$launchArgs"
            Write-Host "To request a start now after registering: $command service start"
            return
        }

        & $nodeSource $entryPath service install @serviceInstallOptions
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Could not register Nadi to start at login. Start in this terminal: $foreground"
            return
        }

        & $nodeSource $entryPath service start
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Registered for next login, but could not start now. Retry with: $command service start"
            Write-Host "Or start in this terminal: $foreground"
            return
        }
        Write-Host "Registered to start at login; start requested. Open http://127.0.0.1:$([int]$port)"
    }

    # Print the highest vX.Y.Z of `git ls-remote --tags` with its commit, comparing numbers.
    # An annotated tag is listed twice; the second line (^{}) has the commit.
    function Select-Release([string[]]$lines) {
        $best = $null
        foreach ($line in $lines) {
            if ($line -notmatch '^([0-9a-f]{40,64})\trefs/tags/(v(\d+)\.(\d+)\.(\d+))(\^\{\})?$') {
                continue
            }
            $release = [pscustomobject]@{
                Sha = $Matches[1]
                Tag = $Matches[2]
                Version = New-Object Version ([int]$Matches[3]), ([int]$Matches[4]), ([int]$Matches[5])
                Peeled = [bool]$Matches[6]
            }
            if (-not $best -or $release.Version -gt $best.Version -or
                ($release.Tag -ceq $best.Tag -and $release.Peeled)) {
                $best = $release
            }
        }
        $best
    }

    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $options = @($args)
    $link = $options -cnotcontains '--no-link'
    $serviceOptOut = $options -ccontains '--no-service'
    $options = @($options | Where-Object { $_ -cnotin '--no-link', '--no-service' })

    # Only this file's own folder counts. The current folder may be any other Nadi checkout.
    if ($PSCommandPath -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'bin\nadi.js'))) {
        Push-Location -LiteralPath $PSScriptRoot
        try {
            if ($node) {
                & $node.Source bin/nadi.js --check-node
            }
            if (-not $node -or $LASTEXITCODE -ne 0 -or -not $npm) {
                [Console]::Error.WriteLine($nodeHelp)
                exit 1
            }

            & $npm.Source ci
            if ($LASTEXITCODE -ne 0) {
                exit $LASTEXITCODE
            }
            $entry = Join-Path $PSScriptRoot 'bin\nadi.js'
            & $node.Source $entry doctor @options
            $status = $LASTEXITCODE
            if ($status -ne 0) {
                [Console]::Error.WriteLine('Fix the blocking checks above, then rerun: node bin/nadi.js doctor')
            } elseif ($options -cnotcontains '--help' -and $options -cnotcontains '-h') {
                Complete-Install $node.Source $entry $PSScriptRoot $link $serviceOptOut @(Get-ServiceInstallOptions $options)
            }
            exit $status
        } finally {
            Pop-Location
        }
    }

    # From here on use throw and return: under `iex`, exit would close the owner's window.
    $settings = @{
        '--channel' = if ($env:NADI_CHANNEL) { $env:NADI_CHANNEL } else { 'stable' }
        '--dir' = $env:NADI_INSTALL_DIR
        '--repo' = if ($env:NADI_REPO_URL) { $env:NADI_REPO_URL } else { 'https://github.com/Heeervas/nadi.git' }
        '--data' = ''
        '--port' = ''
    }
    for ($i = 0; $i -lt $options.Count; $i += 2) {
        if (-not $settings.ContainsKey([string]$options[$i])) {
            throw "Unknown option: $($options[$i]). Use --channel, --dir, --repo, --data, --port, --no-link or --no-service."
        }
        if ($i + 1 -ge $options.Count -or -not $options[$i + 1]) {
            throw "$($options[$i]) needs a value."
        }
        $settings[[string]$options[$i]] = [string]$options[$i + 1]
    }
    $channel = $settings['--channel']
    $repo = $settings['--repo']
    if ($channel -cnotin 'stable', 'main') {
        throw "The channel must be stable or main, not $channel."
    }
    if (-not $settings['--dir']) {
        if (-not $env:LOCALAPPDATA) {
            throw 'LOCALAPPDATA is not set. Choose a folder with NADI_INSTALL_DIR.'
        }
        $settings['--dir'] = Join-Path $env:LOCALAPPDATA 'Nadi\app'
    }
    $resolver = $ExecutionContext.SessionState.Path
    $dir = $resolver.GetUnresolvedProviderPathFromPSPath($settings['--dir']).TrimEnd('\', '/')
    $dataOptions = @()
    if ($settings['--data']) {
        $dataOptions = @('--data', $resolver.GetUnresolvedProviderPathFromPSPath($settings['--data']))
    }

    if ($node) {
        & $node.Source -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)"
    }
    if (-not $node -or $LASTEXITCODE -ne 0 -or -not $npm) {
        throw $nodeHelp
    }
    $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $git) {
        throw 'Install Git for Windows from https://git-scm.com/download/win, then reopen PowerShell and rerun the installer.'
    }

    $entry = Join-Path $dir 'bin\nadi.js'
    if ((Test-Path -LiteralPath (Join-Path $dir '.git')) -and (Test-Path -LiteralPath $entry)) {
        Write-Host "Nadi is already installed in $dir. To update it, run: nadi update"
        Write-Host "Without the nadi command: node $(Format-Literal $entry) update"
        return
    }
    if ((Test-Path -LiteralPath $dir) -and
        (-not (Test-Path -LiteralPath $dir -PathType Container) -or (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1))) {
        throw "$dir already exists and is not a Nadi checkout. Nothing was changed. Choose another folder with NADI_INSTALL_DIR."
    }

    $release = $null
    if ($channel -ceq 'stable') {
        $tags = @(& $git.Source ls-remote --tags -- $repo)
        Confirm-Success "Reading the releases of $repo"
        $release = Select-Release $tags
        if (-not $release) {
            throw 'There is no release (vX.Y.Z) yet. To install the main branch, set $env:NADI_CHANNEL = ''main'' first.'
        }
        Write-Host "Installing Nadi $($release.Tag) in $dir"
    } else {
        Write-Host "Installing Nadi from main in $dir"
    }

    # Prepare it beside the target, so a failed installation leaves nothing half done there.
    $parent = Split-Path -Parent $dir
    $null = New-Item -ItemType Directory -Force -Path $parent
    $stage = Join-Path $parent ".nadi-install-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    try {
        & $git.Source clone --quiet --no-checkout -- $repo $stage
        Confirm-Success 'git clone'
        if ($release) {
            & $git.Source -C $stage checkout --quiet --detach $release.Sha
        } else {
            & $git.Source -C $stage checkout --quiet main
        }
        Confirm-Success 'git checkout'
        if (-not (Test-Path -LiteralPath (Join-Path $stage 'bin\nadi.js'))) {
            throw "$repo is not a Nadi repository."
        }
        Push-Location -LiteralPath $stage
        try {
            & $npm.Source ci
            Confirm-Success 'npm ci'
            if (-not $release) {
                # Otherwise the first update would go back to the newest release.
                & $node.Source bin/nadi.js update --set-channel main @dataOptions
                Confirm-Success 'Saving the update channel'
            }
        } finally {
            Pop-Location
        }
        if (Test-Path -LiteralPath $dir) {
            # Not recursive: this only removes the empty folder found above.
            [IO.Directory]::Delete($dir)
        }
        Move-Item -LiteralPath $stage -Destination $dir
    } finally {
        if (Test-Path -LiteralPath $stage) {
            Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction Continue
        }
    }

    $serviceInstallOptions = $dataOptions
    if ($settings['--port']) {
        $serviceInstallOptions += @('--port', $settings['--port'])
    }
    & $node.Source $entry doctor @serviceInstallOptions
    if ($LASTEXITCODE -eq 0) {
        Complete-Install $node.Source $entry $dir $link $serviceOptOut $serviceInstallOptions
    } else {
        Write-Host "Nadi is installed. Fix the blocking checks above, then rerun: node $(Format-Literal $entry) doctor"
    }
} @args
