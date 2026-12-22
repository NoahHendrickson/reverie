// Two small programs in one, for the self-test's check that the Reverie a
// run hands back outlives the session the run was started from
// (bench/lib/selftest-handback.cjs). Not part of the source player: a file in
// bench/source would change the hash that results are compared by.
//
//   Job <program> [arguments]   runs a program inside a job object that ends
//                               everything in it when it closes and forbids
//                               breaking away, then closes it: a session of
//                               a coding agent, as strict as they come
//   Job                         stands in for Reverie: writes down how it was
//                               started to <its exe>.txt and runs for a minute

using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Job
{
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    const int ExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000; // and neither of the two breakaway flags

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    static void Check(bool worked, string what)
    {
        if (!worked) throw new Exception(what + " failed: error " + Marshal.GetLastWin32Error());
    }

    static int Main(string[] args)
    {
        return args.Length == 0 ? StandIn() : Session(args);
    }

    // Joins the job itself, so that the program starts in it. The job's only
    // handle closes when this process exits, and Windows then ends the rest.
    static int Session(string[] args)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        Check(job != IntPtr.Zero, "CreateJobObject");
        ExtendedLimits limits = new ExtendedLimits();
        limits.Basic.LimitFlags = KillOnJobClose;
        Check(SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)), "SetInformationJobObject");
        Check(AssignProcessToJobObject(job, GetCurrentProcess()), "AssignProcessToJobObject");
        StringBuilder line = new StringBuilder();
        for (int i = 1; i < args.Length; i++) line.Append('"').Append(args[i]).Append("\" ");
        ProcessStartInfo start = new ProcessStartInfo(args[0], line.ToString());
        start.UseShellExecute = false;
        using (Process program = Process.Start(start))
        {
            program.WaitForExit();
            return program.ExitCode;
        }
    }

    static int StandIn()
    {
        bool inJob;
        Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob), "IsProcessInJob");
        using (Process me = Process.GetCurrentProcess())
        {
            string[] lines =
            {
                "pid=" + me.Id,
                "inJob=" + inJob,
                "session=" + me.SessionId,
                "priority=" + me.PriorityClass,
                "folder=" + Environment.CurrentDirectory,
                "APPDATA=" + Environment.GetEnvironmentVariable("APPDATA"),
                "LOCALAPPDATA=" + Environment.GetEnvironmentVariable("LOCALAPPDATA"),
                "marker=" + Environment.GetEnvironmentVariable("REVERIE_BENCH_START"),
            };
            File.WriteAllLines(me.MainModule.FileName + ".txt", lines);
        }
        Thread.Sleep(60000);
        return 0;
    }
}
