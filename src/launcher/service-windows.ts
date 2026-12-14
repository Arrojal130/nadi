/** Per-user Task Scheduler registration, using Windows PowerShell's built-in COM API. */
import { win32 } from "node:path";
import {
    DONE,
    launchTarget,
    NOT_INSTALLED,
    OWNER,
    type Action,
    type Execute,
    type Launch,
    type ManagedService,
} from "./service-launch.ts";

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Windows splits a single command-line string; protect quotes and trailing backslashes. */
function windowsArg(arg: string): string {
    return (
        '"' +
        arg.replace(
            /(\\*)("|$)/g,
            (_, backslashes: string, end: string) => backslashes.repeat(2) + (end ? '\\"' : ""),
        ) +
        '"'
    );
}

/** The opposite of `windowsArg`, for a command where every argument is quoted. */
function splitCommand(command: string): string[] {
    return [...command.matchAll(/"((?:\\.|[^"\\])*)"/g)].map(([, arg]) =>
        arg!.replace(
            /(\\+)("|$)/g,
            (_, backslashes: string, end: string) =>
                "\\".repeat(Math.floor(backslashes.length / 2)) + end,
        ),
    );
}

function registration({ checkout, node, args }: Launch, system: string): string {
    const script = win32.join(checkout, "contrib", "windows", "nadi-logon.wsf");

    // Task Scheduler and WScript.Shell expand percent-delimited environment variables.
    if ([system, script, node, ...args].some((arg) => arg.includes("%"))) {
        throw new Error("Windows start-at-login paths cannot contain a percent sign.");
    }

    // WScript drops the quotes inside an argument, so the command travels as four hex digits per UTF-16 unit.
    const command = [node, ...args].map(windowsArg).join(" ");
    let child = "";

    for (let index = 0; index < command.length; index++) {
        child += command.charCodeAt(index).toString(16).padStart(4, "0");
    }

    return `
$definition.RegistrationInfo.Description = ${literal(OWNER)}
$definition.Principal.UserId = $sid
$definition.Principal.LogonType = 3  # InteractiveToken: no password or batch-logon right
$definition.Principal.RunLevel = 0  # LeastPrivilege
$definition.Settings.DisallowStartIfOnBatteries = $false
$definition.Settings.StopIfGoingOnBatteries = $false
$definition.Settings.ExecutionTimeLimit = 'PT0S'
$trigger = $definition.Triggers.Create(9)  # logon
$trigger.UserId = $sid
$exec = $definition.Actions.Create(0)  # exec
$exec.Path = ${literal(win32.join(system, "wscript.exe"))}
$exec.Arguments = ${literal(`//B //Nologo ${windowsArg(script)} ${child}`)}
$exec.WorkingDirectory = ${literal(checkout)}
`;
}

/** Ending a task ends only wscript: end the Nadi it started with it, by the task's own process id. */
function endTree(system: string): string {
    return `foreach ($instance in $task.GetInstances(0)) {
    & ${literal(win32.join(system, "taskkill.exe"))} /T /F /PID $instance.EnginePID | Out-Null
}`;
}

/** A task that still has an instance ignores Run, so wait until the old one is gone. */
function stopTask(system: string): string {
    return `${endTree(system)}
for ($i = 0; $i -lt 40 -and $task.GetInstances(0).Count -gt 0; $i++) { Start-Sleep -Milliseconds 250 }
if ($task.GetInstances(0).Count -gt 0) { Write-Output 'Could not stop Nadi. Check Task Scheduler.'; exit 1 }`;
}

function operation(action: Action | "inspect", launch: Launch | undefined, system: string): string {
    const installed = `if (-not $task) { Write-Output '${NOT_INSTALLED} Run nadi service install first.'; exit 1 }`;

    switch (action) {
        case "inspect":
            // Base64, because the console's code page would damage accents in a path.
            return `if (-not $task) { Write-Output 'absent'; exit 0 }
$exec = $task.Definition.Actions.Item(1)
$json = @{ state = [int]$task.State; checkout = $exec.WorkingDirectory; arguments = $exec.Arguments } | ConvertTo-Json -Compress
Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))`;
        case "start":
            return `${installed}
if ($task.GetInstances(0).Count -eq 0) { $null = $task.Run($null) }
Write-Output '${DONE.start}'`;
        case "stop":
            return `${installed}
${stopTask(system)}
Write-Output '${DONE.stop}'`;
        case "restart":
            return `${installed}
${stopTask(system)}
$null = $task.Run($null)
Write-Output '${DONE.restart}'`;
        case "status":
            return `if ($task) { Write-Output "Managed registration: $name (state $($task.State))." }
else { Write-Output '${NOT_INSTALLED}' }`;
        case "uninstall":
            return `if (-not $task) { Write-Output '${NOT_INSTALLED}'; exit 0 }
${endTree(system)}
$folder.DeleteTask($name, 0)
Write-Output 'Removed the Nadi start-at-login registration. Nadi data was not removed.'`;
        case "install":
            return `$definition = $scheduler.NewTask(0)
${registration(launch!, system)}
if ($task) {
    $existing = $task.Definition.Actions
    if ($existing.Count -ne 1 -or $existing.Item(1).Path -cne $exec.Path -or
        $existing.Item(1).Arguments -cne $exec.Arguments -or $existing.Item(1).WorkingDirectory -cne $exec.WorkingDirectory) {
        Write-Output 'Nadi start at login is already installed with different settings. Uninstall it before changing them.'
        exit 1
    }
    $task.Enabled = $true
} else {
    # TASK_CREATE, not create-or-update: do not take over a task created since GetTask.
    $null = $folder.RegisterTaskDefinition($name, $definition, 2, $sid, $null, 3, $null)
}
Write-Output 'Nadi is registered to start at the next login. To remove it, run nadi service uninstall.'`;
    }
}

const FOREIGN = "A registration exists but is not managed by nadi service.";

/** Undefined without a registration. */
export function inspectWindowsService(
    system: string,
    execute: Execute,
): ManagedService | undefined {
    const output = windowsService("inspect", undefined, system, execute).trim();

    if (output === "absent") {
        return undefined;
    }

    if (output === FOREIGN) {
        return { managed: false, foreign: true, active: false };
    }

    const task = JSON.parse(Buffer.from(output, "base64").toString("utf8")) as {
        state: number;
        checkout: string;
        arguments: string;
    };
    const hex = / ([0-9a-f]+)$/.exec(task.arguments)?.[1] ?? "";
    const command = String.fromCharCode(
        ...(hex.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)),
    );

    return {
        managed: true,
        foreign: false,
        // Queued or running.
        active: task.state === 2 || task.state === 4,
        ...launchTarget(task.checkout, splitCommand(command)),
    };
}

export function windowsService(
    action: Action | "inspect",
    launch: Launch | undefined,
    system: string,
    execute: Execute,
): string {
    const source = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "Nadi-$sid"
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$folder = $scheduler.GetFolder('\\')
$task = $null
try { $task = $folder.GetTask($name) } catch {
    if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }  # ERROR_FILE_NOT_FOUND
}
if ($task -and $task.Definition.RegistrationInfo.Description -cne ${literal(OWNER)}) {
    Write-Output '${FOREIGN}'
    exit ${action === "status" || action === "inspect" ? 0 : 1}
}
${operation(action, launch, system)}
`;
    const encoded = Buffer.from(source, "utf16le").toString("base64");
    const result = execute(win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        encoded,
    ]);

    if (result.status !== 0) {
        throw new Error(
            result.stdout ||
                `Could not ${action} the Nadi Task Scheduler task. Check Task Scheduler from your Windows login session.`,
        );
    }

    return result.stdout;
}
