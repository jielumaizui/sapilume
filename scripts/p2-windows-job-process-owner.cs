using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.ExceptionServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Sapilume.P2.WindowsCi
{
    public sealed class JobProcessRunResult
    {
        public uint DirectProcessId { get; internal set; }
        public uint DirectExitCode { get; internal set; }
        public bool TimedOut { get; internal set; }
        public uint TotalOwnedProcessCount { get; internal set; }
        public uint ActiveBeforeCleanup { get; internal set; }
        public uint ActiveAfterCleanup { get; internal set; }
    }

    public static class JobProcessOwner
    {
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const uint STARTF_USESTDHANDLES = 0x00000100;
        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const uint WAIT_TIMEOUT = 0x00000102;
        private const uint WAIT_FAILED = 0xffffffff;
        private const int JobObjectBasicAccountingInformation = 1;
        private const int JobObjectExtendedLimitInformation = 9;
        private const int OwnerWatchdogOverheadMilliseconds = 5_000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        {
            public long TotalUserTime;
            public long TotalKernelTime;
            public long ThisPeriodTotalUserTime;
            public long ThisPeriodTotalKernelTime;
            public uint TotalPageFaultCount;
            public uint TotalProcesses;
            public uint ActiveProcesses;
            public uint TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public uint cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint informationLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(
            IntPtr job,
            int informationClass,
            out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information,
            uint informationLength,
            IntPtr returnLength
        );

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(
            string applicationName,
            StringBuilder commandLine,
            IntPtr processAttributes,
            IntPtr threadAttributes,
            bool inheritHandles,
            uint creationFlags,
            IntPtr environment,
            string currentDirectory,
            ref STARTUPINFO startupInfo,
            out PROCESS_INFORMATION processInformation
        );

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int standardHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(
            IntPtr sourceProcess,
            IntPtr sourceHandle,
            IntPtr targetProcess,
            out IntPtr targetHandle,
            uint desiredAccess,
            bool inheritHandle,
            uint options
        );

        public static JobProcessRunResult Run(
            string executable,
            string[] arguments,
            string workingDirectory,
            int deadlineMilliseconds,
            int cleanupDeadlineMilliseconds
        )
        {
            if (string.IsNullOrWhiteSpace(executable)) throw new ArgumentException("Executable is required.", nameof(executable));
            if (arguments == null) throw new ArgumentNullException(nameof(arguments));
            if (string.IsNullOrWhiteSpace(workingDirectory)) throw new ArgumentException("Working directory is required.", nameof(workingDirectory));
            if (deadlineMilliseconds < 1) throw new ArgumentOutOfRangeException(nameof(deadlineMilliseconds));
            if (cleanupDeadlineMilliseconds < 1) throw new ArgumentOutOfRangeException(nameof(cleanupDeadlineMilliseconds));

            JobProcessRunResult result = null;
            Exception failure = null;
            var worker = new Thread(() =>
            {
                try
                {
                    result = RunCore(executable, arguments, workingDirectory, deadlineMilliseconds, cleanupDeadlineMilliseconds);
                }
                catch (Exception error)
                {
                    failure = error;
                }
            })
            {
                IsBackground = true,
                Name = "sapilume-p2-windows-job-owner"
            };
            worker.Start();
            var watchdogMilliseconds = checked(deadlineMilliseconds + cleanupDeadlineMilliseconds + OwnerWatchdogOverheadMilliseconds);
            if (!worker.Join(watchdogMilliseconds))
            {
                Environment.FailFast("P2_WINDOWS_JOB_OWNER_WATCHDOG_EXPIRED");
            }
            if (failure != null) ExceptionDispatchInfo.Capture(failure).Throw();
            return result ?? throw new InvalidOperationException("P2_WINDOWS_JOB_OWNER_RESULT_MISSING");
        }

        private static JobProcessRunResult RunCore(
            string executable,
            string[] arguments,
            string workingDirectory,
            int deadlineMilliseconds,
            int cleanupDeadlineMilliseconds
        )
        {
            IntPtr job = IntPtr.Zero;
            var processInformation = new PROCESS_INFORMATION();
            var assigned = false;
            var cleanupComplete = false;
            try
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) ThrowLastWin32("CreateJobObjectW");
                ConfigureKillOnClose(job);

                var startupInfo = CreateStartupInfo(out var inheritedHandles);
                try
                {
                    var commandLine = BuildCommandLine(executable, arguments);
                    if (!CreateProcess(
                        executable,
                        commandLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        inheritedHandles.Length == 3,
                        CREATE_SUSPENDED,
                        IntPtr.Zero,
                        workingDirectory,
                        ref startupInfo,
                        out processInformation
                    ))
                    {
                        ThrowLastWin32("CreateProcessW");
                    }
                }
                finally
                {
                    foreach (var handle in inheritedHandles) CloseIfValid(handle);
                }

                if (!AssignProcessToJobObject(job, processInformation.hProcess)) ThrowLastWin32("AssignProcessToJobObject");
                assigned = true;
                if (ResumeThread(processInformation.hThread) == WAIT_FAILED) ThrowLastWin32("ResumeThread");
                CloseIfValid(processInformation.hThread);
                processInformation.hThread = IntPtr.Zero;

                var wait = WaitForSingleObject(processInformation.hProcess, checked((uint)deadlineMilliseconds));
                if (wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT)
                {
                    if (wait == WAIT_FAILED) ThrowLastWin32("WaitForSingleObject");
                    throw new InvalidOperationException("P2_WINDOWS_JOB_OWNER_WAIT_INVALID");
                }
                var timedOut = wait == WAIT_TIMEOUT;
                uint directExitCode = 124;
                if (!timedOut && !GetExitCodeProcess(processInformation.hProcess, out directExitCode)) ThrowLastWin32("GetExitCodeProcess");

                var beforeCleanup = QueryAccounting(job);
                if (!TerminateJobObject(job, timedOut ? 124u : directExitCode)) ThrowLastWin32("TerminateJobObject");
                var cleanupClock = Stopwatch.StartNew();
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION afterCleanup;
                while (true)
                {
                    afterCleanup = QueryAccounting(job);
                    if (afterCleanup.ActiveProcesses == 0) break;
                    if (cleanupClock.ElapsedMilliseconds >= cleanupDeadlineMilliseconds)
                    {
                        throw new TimeoutException("P2_WINDOWS_JOB_OWNER_CLEANUP_DEADLINE");
                    }
                    Thread.Sleep(10);
                }
                cleanupComplete = true;
                return new JobProcessRunResult
                {
                    DirectProcessId = processInformation.dwProcessId,
                    DirectExitCode = directExitCode,
                    TimedOut = timedOut,
                    TotalOwnedProcessCount = Math.Max(beforeCleanup.TotalProcesses, afterCleanup.TotalProcesses),
                    ActiveBeforeCleanup = beforeCleanup.ActiveProcesses,
                    ActiveAfterCleanup = afterCleanup.ActiveProcesses
                };
            }
            finally
            {
                if (!cleanupComplete && job != IntPtr.Zero) TerminateJobObject(job, 125);
                if (!assigned && processInformation.hProcess != IntPtr.Zero) TerminateProcess(processInformation.hProcess, 125);
                CloseIfValid(processInformation.hThread);
                CloseIfValid(processInformation.hProcess);
                CloseIfValid(job);
            }
        }

        private static void ConfigureKillOnClose(IntPtr job)
        {
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            var size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
            var pointer = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(limits, pointer, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, pointer, checked((uint)size)))
                {
                    ThrowLastWin32("SetInformationJobObject");
                }
            }
            finally
            {
                Marshal.FreeHGlobal(pointer);
            }
        }

        private static JOBOBJECT_BASIC_ACCOUNTING_INFORMATION QueryAccounting(IntPtr job)
        {
            if (!QueryInformationJobObject(
                job,
                JobObjectBasicAccountingInformation,
                out var accounting,
                checked((uint)Marshal.SizeOf<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>()),
                IntPtr.Zero
            ))
            {
                ThrowLastWin32("QueryInformationJobObject");
            }
            return accounting;
        }

        private static STARTUPINFO CreateStartupInfo(out IntPtr[] inheritedHandles)
        {
            var input = DuplicateStandardHandle(-10);
            var output = DuplicateStandardHandle(-11);
            var error = DuplicateStandardHandle(-12);
            if (input == IntPtr.Zero || output == IntPtr.Zero || error == IntPtr.Zero)
            {
                CloseIfValid(input);
                CloseIfValid(output);
                CloseIfValid(error);
                inheritedHandles = Array.Empty<IntPtr>();
                return new STARTUPINFO { cb = checked((uint)Marshal.SizeOf<STARTUPINFO>()) };
            }
            inheritedHandles = new[] { input, output, error };
            return new STARTUPINFO
            {
                cb = checked((uint)Marshal.SizeOf<STARTUPINFO>()),
                dwFlags = STARTF_USESTDHANDLES,
                hStdInput = input,
                hStdOutput = output,
                hStdError = error
            };
        }

        private static IntPtr DuplicateStandardHandle(int identifier)
        {
            var source = GetStdHandle(identifier);
            if (source == IntPtr.Zero || source == new IntPtr(-1)) return IntPtr.Zero;
            var current = GetCurrentProcess();
            if (!DuplicateHandle(current, source, current, out var duplicate, 0, true, DUPLICATE_SAME_ACCESS)) return IntPtr.Zero;
            return duplicate;
        }

        private static StringBuilder BuildCommandLine(string executable, string[] arguments)
        {
            var commandLine = new StringBuilder(QuoteArgument(executable));
            foreach (var argument in arguments)
            {
                commandLine.Append(' ');
                commandLine.Append(QuoteArgument(argument ?? string.Empty));
            }
            return commandLine;
        }

        private static string QuoteArgument(string value)
        {
            if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
            var quoted = new StringBuilder("\"");
            var backslashes = 0;
            foreach (var character in value)
            {
                if (character == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (character == '"')
                {
                    quoted.Append('\\', backslashes * 2 + 1);
                    quoted.Append('"');
                    backslashes = 0;
                    continue;
                }
                quoted.Append('\\', backslashes);
                backslashes = 0;
                quoted.Append(character);
            }
            quoted.Append('\\', backslashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }

        private static void CloseIfValid(IntPtr handle)
        {
            if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
        }

        private static void ThrowLastWin32(string operation)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"P2_WINDOWS_JOB_OWNER_{operation.ToUpperInvariant()}_FAILED");
        }
    }
}
