using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

// Owns the only job handle. The child inherits only the three standard streams.
public static class NightShiftJob {
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr Process, Thread; public int Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)] struct Security { public int Size; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr Min, Max;
        public uint Active;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public BasicLimits Basic;
        public ulong Reads, Writes, Others, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint Faults, Total, Active, Terminated;
    }
    const string K = "kernel32.dll";
    [DllImport(K, SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport(K, SetLastError=true)] static extern bool GetProcessTimes(IntPtr p, out long created, out long exited, out long kernel, out long user);
    [DllImport(K, SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport(K, SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits limits, uint size);
    [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting accounting, uint size, IntPtr returned);
    [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport(K, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport(K, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport(K)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string file, StringBuilder command,
        IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport(K, SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport(K, SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(K, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport(K, SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref Security attributes, uint size);
    [DllImport(K, SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport(K)] static extern IntPtr GetCurrentProcess();
    [DllImport(K)] static extern IntPtr GetStdHandle(int kind);
    [DllImport(K, SetLastError=true)] static extern bool DuplicateHandle(IntPtr fromProcess, IntPtr handle, IntPtr toProcess, out IntPtr copy,
        uint access, bool inherit, uint options);

    static void Check(bool ok, string api) {
        if (ok) return;
        int code = Marshal.GetLastWin32Error();
        throw new InvalidOperationException(api + " failed (Win32 " + code + "): " + new Win32Exception(code).Message);
    }
    static void Close(IntPtr handle) { if (handle != IntPtr.Zero) CloseHandle(handle); }
    static long Created(IntPtr handle) {
        long created, exited, kernel, user;
        Check(GetProcessTimes(handle, out created, out exited, out kernel, out user), "GetProcessTimes");
        return DateTime.FromFileTimeUtc(created).Ticks;
    }
    static bool Stopped(IntPtr handle) {
        uint status = WaitForSingleObject(handle, 0);
        Check(status == 0 || status == 258, "WaitForSingleObject");
        return status == 0;
    }
    static uint Active(IntPtr job) {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
        return data.Active;
    }
    static void Drain(IntPtr job) {
        if (Active(job) == 0) return;
        Check(TerminateJobObject(job, 1), "TerminateJobObject");
        var watch = Stopwatch.StartNew();
        while (Active(job) != 0) {
            if (watch.ElapsedMilliseconds >= 5000) throw new InvalidOperationException("QueryInformationJobObject did not report zero active processes");
            Thread.Sleep(20);
        }
    }
    static IntPtr InheritableStd(int kind) {
        IntPtr copy, self = GetCurrentProcess();
        Check(DuplicateHandle(self, GetStdHandle(kind), self, out copy, 0, true, 2), "DuplicateHandle");
        return copy;
    }
    static void Attribute(IntPtr list, int key, IntPtr data, int count) {
        Check(UpdateProcThreadAttribute(list, 0, new IntPtr(key), data, new IntPtr(IntPtr.Size * count), IntPtr.Zero, IntPtr.Zero),
            "UpdateProcThreadAttribute(" + key.ToString("X") + ")");
    }
    static void Save(string path, string line) {
        string pending = path + ".pending";
        using (var file = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            var bytes = Encoding.ASCII.GetBytes(line);
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
        File.Move(pending, path);
    }

    public static int Main() {
        try {
            using (var protocol = new StreamReader(new FileStream(new SafeFileHandle(GetStdHandle(-10), false), FileAccess.Read), Encoding.ASCII)) {
                int pid = Int32.Parse(Read(protocol));
                long start = Int64.Parse(Read(protocol));
                int timeout = Int32.Parse(Read(protocol));
                string command = Read(protocol), directory = Read(protocol), input = Read(protocol), receipt = Read(protocol), nonce = Read(protocol);
                Run(protocol, pid, start, timeout, command, directory, input, receipt, nonce);
            }
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.GetBaseException().Message);
            return 1;
        }
    }
    static string Read(TextReader protocol) {
        return Encoding.UTF8.GetString(Convert.FromBase64String(protocol.ReadLine()));
    }

    static bool Cancelled(string path, string nonce) {
        if (!File.Exists(path)) return false;
        try { return File.ReadAllText(path, Encoding.ASCII) == nonce; }
        catch (IOException) { return false; } // The owner may still be writing the request.
    }

    static void Run(TextReader protocol, int ownerPid, long ownerStart, int timeout, string command, string directory, string input, string receipt, string nonce) {
        IntPtr owner = IntPtr.Zero, job = IntPtr.Zero, list = IntPtr.Zero, values = IntPtr.Zero;
        IntPtr read = IntPtr.Zero, write = IntPtr.Zero, output = IntPtr.Zero, error = IntPtr.Zero;
        Child child = new Child();
        bool initialized = false;
        try {
            owner = OpenProcess(0x101000, false, ownerPid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
            Check(owner != IntPtr.Zero, "OpenProcess(owner)");
            if (Created(owner) / 10 != ownerStart / 10 || Stopped(owner)) throw new InvalidOperationException("Owning process identity differs");
            job = CreateJobObjectW(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "CreateJobObjectW");
            var limits = new Limits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no breakaway)
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits))), "SetInformationJobObject");
            var security = new Security { Size = Marshal.SizeOf(typeof(Security)), Inherit = 1 };
            Check(CreatePipe(out read, out write, ref security, 0), "CreatePipe");
            Check(SetHandleInformation(write, 1, 0), "SetHandleInformation");
            output = InheritableStd(-11); error = InheritableStd(-12);
            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
            Check(bytes != IntPtr.Zero, "InitializeProcThreadAttributeList(size)");
            list = Marshal.AllocHGlobal(bytes);
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref bytes), "InitializeProcThreadAttributeList");
            initialized = true;
            values = Marshal.AllocHGlobal(4 * IntPtr.Size);
            Marshal.WriteIntPtr(values, 0, job);
            Marshal.WriteIntPtr(values, IntPtr.Size, read);
            Marshal.WriteIntPtr(values, 2 * IntPtr.Size, output);
            Marshal.WriteIntPtr(values, 3 * IntPtr.Size, error);
            Attribute(list, 0x2000D, values, 1); // PROC_THREAD_ATTRIBUTE_JOB_LIST: kernel assignment at creation
            Attribute(list, 0x20002, IntPtr.Add(values, IntPtr.Size), 3); // HANDLE_LIST
            var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)), Flags = 0x100, Input = read, Output = output, Error = error, Attributes = list };
            Check(CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
                0x08080004, IntPtr.Zero, directory, ref startup, out child), "CreateProcessW(suspended job member)");
            bool member;
            Check(IsProcessInJob(child.Process, job, out member), "IsProcessInJob");
            if (!member) throw new InvalidOperationException("Writer is not a member of its job");
            long childStart = Created(child.Process);
            Close(read); read = IntPtr.Zero;
            Console.WriteLine("READY " + child.Pid + " " + childStart);
            Console.Out.Flush();
            var release = Task.Factory.StartNew(() => protocol.ReadLine(), TaskCreationOptions.LongRunning);
            var watch = Stopwatch.StartNew();
            while (!release.IsCompleted && !Stopped(owner) && watch.ElapsedMilliseconds < timeout) Thread.Sleep(20);
            string reason = Stopped(owner) ? "owner" : watch.ElapsedMilliseconds >= timeout ? "timeout" : "cancelled";
            uint exit = 0;
            if (reason == "cancelled" && release.IsCompleted && release.Result == nonce) {
                Check(ResumeThread(child.Thread) != UInt32.MaxValue, "ResumeThread");
                var destination = new SafeFileHandle(write, true);
                write = IntPtr.Zero;
                Task.Factory.StartNew(() => {
                    try {
                        using (destination)
                        using (var contents = new FileStream(destination, FileAccess.Write)) {
                            var data = Convert.FromBase64String(input);
                            contents.Write(data, 0, data.Length);
                        }
                    } catch (IOException) { /* Writer closed stdin. */ }
                }, TaskCreationOptions.LongRunning);
                string cancel = receipt + ".cancel";
                while (true) {
                    if (Cancelled(cancel, nonce)) { reason = "cancelled"; break; }
                    if (Stopped(owner)) { reason = "owner"; break; }
                    if (watch.ElapsedMilliseconds >= timeout) { reason = "timeout"; break; }
                    if (Stopped(child.Process)) {
                        Check(GetExitCodeProcess(child.Process, out exit), "GetExitCodeProcess");
                        reason = "exit";
                        break;
                    }
                    Thread.Sleep(20);
                }
            }
            Drain(job);
            Save(receipt, nonce + " " + ownerPid + " " + ownerStart + " " + child.Pid + " " + childStart + " " + reason + " " + exit);
        } finally {
            // Closing on all exception paths still kills the job, but is not a recovery receipt.
            Close(job); Close(owner); Close(child.Thread); Close(child.Process);
            Close(read); Close(write); Close(output); Close(error);
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (values != IntPtr.Zero) Marshal.FreeHGlobal(values);
        }
    }
}
