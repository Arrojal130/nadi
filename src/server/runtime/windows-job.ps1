# Windows PowerShell ships with Windows 11. Use its managed interop to talk to the kernel Job Object;
# no installed module or resident helper. A handle held by Bash keeps the job name available.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap {
    if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
        [Console]::Error.WriteLine($_.Exception.Message)
    } else {
        Write-Error -ErrorAction Continue -Message $_.Exception.Message
    }
    exit 1
}
Add-Type -WarningAction SilentlyContinue -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class NadiJob {
    const int AlreadyExists = 183, FileNotFound = 2, MoreData = 234;
    const uint Query = 4, Terminate = 8;
    const int BasicProcessIdList = 3, ExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000, CreateSuspended = 4, CreateNoWindow = 0x08000000;
    const uint CreateBreakaway = 0x01000000, ExtendedStartupInfo = 0x00080000;
    static readonly IntPtr JobListAttribute = new IntPtr(0x0002000D);

    [DllImport("kernel32.dll")]
    static extern void SetLastError(uint error);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate,
        uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int length, IntPtr returnedLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref StartupInfoEx startup, out ProcessInfo process);

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, xSize, ySize, xChars, yChars, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo info; public IntPtr attributes; }

    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessInfo {
        internal IntPtr process, thread;
        internal uint pid, tid;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priorityClass, schedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public BasicLimits basic;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    public static IntPtr CreateJob(string name) {
        // Unlike modern .NET, Windows PowerShell's .NET Framework does not clear this before P/Invoke.
        SetLastError(0);
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        int error = Marshal.GetLastWin32Error();
        if (job == IntPtr.Zero) throw new Win32Exception(error);
        JobLimits limits = new JobLimits();
        limits.basic.flags = KillOnJobClose;
        if (error == AlreadyExists || !SetInformationJobObject(job, ExtendedLimitInformation,
                ref limits, Marshal.SizeOf(typeof(JobLimits)))) {
            if (error != AlreadyExists) error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }
        return job;
    }

    public static ProcessInfo Prepare(IntPtr job, string application, string command) {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr list = Marshal.AllocHGlobal(IntPtr.Add(size, IntPtr.Size));
        IntPtr value = IntPtr.Add(list, size.ToInt32());
        Marshal.WriteIntPtr(value, job);
        try {
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            // The attribute list references this memory until CreateProcess and DeleteProcThreadAttributeList return.
            if (!UpdateProcThreadAttribute(list, 0, JobListAttribute, value,
                    new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) {
                int error = Marshal.GetLastWin32Error();
                DeleteProcThreadAttributeList(list);
                throw new Win32Exception(error);
            }
            try {
                StartupInfoEx startup = new StartupInfoEx();
                startup.info.size = Marshal.SizeOf(typeof(StartupInfoEx));
                startup.attributes = list;
                ProcessInfo child;
                // Leave libuv's kill-on-close job and join ours atomically; inherit no launcher pipes.
                uint flags = CreateSuspended | CreateBreakaway | CreateNoWindow | ExtendedStartupInfo;
                if (!CreateProcess(application, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
                        false, flags, IntPtr.Zero, null, ref startup, out child)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                return child;
            } finally { DeleteProcThreadAttributeList(list); }
        } finally { Marshal.FreeHGlobal(list); }
    }

    public static uint Run(IntPtr job, ProcessInfo child) {
        // Resume before transferring the handle. If the launcher dies during transfer, kill-on-close
        // ends the job rather than stranding a suspended Bash. The reserved request is never replayed.
        if (ResumeThread(child.thread) == uint.MaxValue) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        IntPtr retained;
        if (!DuplicateHandle(GetCurrentProcess(), job, child.process, out retained, Query, false, 0)) {
            int error = Marshal.GetLastWin32Error();
            // A fast command can exit before the handoff; its existing receipt/exit file still applies.
            if (WaitForSingleObject(child.process, 50) != 0) throw new Win32Exception(error);
        }
        return child.pid;
    }

    public static void Release(ProcessInfo child) {
        CloseHandle(child.thread);
        CloseHandle(child.process);
    }

    static IntPtr Open(string name, uint access) {
        IntPtr job = OpenJobObject(access, false, name);
        if (job == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error != FileNotFound) throw new Win32Exception(error);
        }
        return job;
    }

    public static ulong Member(string name) {
        IntPtr job = Open(name, Query);
        if (job == IntPtr.Zero) return 0;
        try {
            for (int count = 32; count <= 4096; count *= 2) {
                int size = 8 + count * IntPtr.Size;
                IntPtr data = Marshal.AllocHGlobal(size);
                try {
                    if (QueryInformationJobObject(job, BasicProcessIdList, data, size, IntPtr.Zero)) {
                        if (Marshal.ReadInt32(data, 4) == 0) return 0;
                        return (ulong)Marshal.ReadIntPtr(data, 8).ToInt64();
                    }
                    int error = Marshal.GetLastWin32Error();
                    if (error != MoreData) throw new Win32Exception(error);
                } finally { Marshal.FreeHGlobal(data); }
            }
            throw new InvalidOperationException("Too many processes to observe this background job.");
        } finally { CloseHandle(job); }
    }

    public static void Stop(string name) {
        IntPtr job = Open(name, Terminate);
        if (job == IntPtr.Zero) return;
        try {
            if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { CloseHandle(job); }
    }
}
'@

$name = $env:NADI_WIN_JOB
switch ($env:NADI_WIN_ACTION) {
    'probe' {
        $job = [NadiJob]::CreateJob('Global\NadiBackground-Probe-' + [Guid]::NewGuid().ToString())
        [void][NadiJob]::CloseHandle($job)
        [Console]::WriteLine(0)
    }
    'member' { [Console]::WriteLine([NadiJob]::Member($name)) }
    'stop' { [NadiJob]::Stop($name) }
    'launch' {
        $shell = $env:NADI_WIN_SHELL
        $command = $env:NADI_WIN_COMMAND
        Remove-Item Env:NADI_WIN_JOB, Env:NADI_WIN_ACTION, Env:NADI_WIN_SHELL, Env:NADI_WIN_COMMAND, Env:PSModulePath -ErrorAction SilentlyContinue
        $job = [NadiJob]::CreateJob($name)
        try {
            $child = [NadiJob]::Prepare($job, $shell, $command)
            try {
                [Console]::WriteLine('ready')
                # EOF (server died or authorization failed) is not permission to run Bash.
                if ([Console]::ReadLine() -ceq 'launch') {
                    [Console]::WriteLine([NadiJob]::Run($job, $child))
                }
            } finally { [NadiJob]::Release($child) }
        } finally { [void][NadiJob]::CloseHandle($job) }
    }
    default { throw 'Unknown background job operation.' }
}
