using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

// Runs only inside the isolated tester desktop. All window commands are confined to the launched job.
static class B02Ui {
    const string InstallDir = @"C:\Users\tester\AppData\Local\NextShell";
    const string PromptTitle = "NextShell · IP database";
    const uint WM_COMMAND = 0x0111, BM_GETCHECK = 0xF0, BM_SETCHECK = 0xF1, DM_GETDEFID = 0x400;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const int IDOK = 1, IDCANCEL = 2, IDYES = 6, IDNO = 7;
    static readonly string[] Libraries = { "ip2region.xdb", "dbip-city-lite.mmdb" };
    static string Root, Temp, Label, Mode;
    static bool Uninstall;
    static readonly HashSet<string> Reported = new HashSet<string>();
    static readonly HashSet<string> ProcessEvidence = new HashSet<string>();
    static readonly string[] Choices = new string[2];

    delegate bool WindowCallback(IntPtr h, IntPtr ignored);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback fn, IntPtr unused);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, WindowCallback fn, IntPtr unused);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder value, int length);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder value, int length);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT rect);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg,
        IntPtr w, IntPtr l, uint flags, uint limit, out IntPtr result);
    [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, StdIn, StdOut, StdErr;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint Pid, ThreadId;
    }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
        public long PerProcess, PerJob;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
        public BasicLimit Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,
        int kind, ref ExtendedLimit value, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,
        int kind, IntPtr value, uint size, out uint returned);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app,
        StringBuilder command, IntPtr processAttrs, IntPtr threadAttrs, bool inherit, uint flags,
        IntPtr env, string cwd, ref StartupInfo start, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(
        IntPtr process, uint flags, StringBuilder name, ref int length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok, string error) { if (!ok) throw new InvalidOperationException(error); }
    static bool Same(string a, string b) { return string.Equals(a, b, StringComparison.OrdinalIgnoreCase); }
    static void Emit(string type, params object[] fields) {
        Console.WriteLine(type + "\t" + string.Join("\t", fields));
        Console.Out.Flush();
    }
    static string Text(IntPtr h) {
        var value = new StringBuilder(1024);
        if (GetWindowText(h, value, value.Capacity) != 0) return value.ToString();
        // GetWindowText cannot read a cross-process child edit. WM_GETTEXT uses a marshalled buffer.
        var buffer = Marshal.AllocHGlobal(2048);
        try {
            Marshal.WriteInt16(buffer, 0);
            Message(h, 0xD, new IntPtr(1024), buffer);
            return Marshal.PtrToStringUni(buffer);
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    static string Class(IntPtr h) {
        var value = new StringBuilder(128);
        GetClassName(h, value, value.Capacity);
        return value.ToString();
    }
    static IntPtr Message(IntPtr h, uint msg, IntPtr w, IntPtr l) {
        IntPtr value;
        Check(SendMessageTimeout(h, msg, w, l, 2, 1500, out value) != IntPtr.Zero, "window did not answer");
        return value;
    }
    static IEnumerable<IntPtr> Children(IntPtr h) {
        var list = new List<IntPtr>();
        EnumChildWindows(h, delegate(IntPtr child, IntPtr _) {
            if (IsWindowVisible(child)) list.Add(child);
            return true;
        }, IntPtr.Zero);
        return list;
    }
    static string ButtonText(IntPtr h) {
        string text = Text(h).Replace("&", "").Trim();
        if (text == "是(Y)") return "Yes";
        if (text == "否(N)") return "No";
        string compact = Regex.Replace(text, @"\s", "");
        if (compact == "确定" || compact == "确定(O)") return "OK";
        return text;
    }
    static IntPtr Button(IntPtr h, int id) {
        var b = GetDlgItem(h, id);
        return b != IntPtr.Zero && IsWindowVisible(b) && IsWindowEnabled(b) && Class(b) == "Button" ? b : IntPtr.Zero;
    }
    static void Click(IntPtr job, IntPtr h, int pid, int id, string text) {
        int observed;
        GetWindowThreadProcessId(h, out observed);
        Check(observed == pid && Class(h) == "#32770" && JobProcess(job, pid) != null, "window identity changed");
        var b = Button(h, id);
        Check(b != IntPtr.Zero, "button unavailable: " + id);
        string caption = ButtonText(b);
        Check(caption == text, "button label changed: " + caption);
        // BN_CLICKED is zero. Notify the verified dialog without requiring it to
        // regain foreground activation after the separate database prompt.
        Check(PostMessage(h, WM_COMMAND, new IntPtr(id), b), "could not post checked button command");
    }
    static void Shot(IntPtr h, string kind) {
        RECT r;
        Check(GetWindowRect(h, out r) && r.Right > r.Left && r.Bottom > r.Top &&
            r.Right - r.Left < 2048 && r.Bottom - r.Top < 2048, "invalid screenshot bounds");
        string name = Label + "-" + kind + ".png";
        using (var image = new Bitmap(r.Right - r.Left, r.Bottom - r.Top)) {
            using (var canvas = Graphics.FromImage(image)) {
                var dc = canvas.GetHdc();
                try { Check(PrintWindow(h, dc, 0), "could not capture verified dialog"); }
                finally { canvas.ReleaseHdc(dc); }
            }
            using (var file = new FileStream(Path.Combine(Root, name), FileMode.CreateNew)) image.Save(file, ImageFormat.Png);
        }
        Emit("shot", name);
    }
    static string JobProcess(IntPtr job, int pid) {
        int session;
        if (!ProcessIdToSessionId(pid, out session) || session != Process.GetCurrentProcess().SessionId) return null;
        // Read through one handle so a short-lived NSIS child can exit without a module-enumeration race.
        var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return null;
        try {
            bool member;
            if (!IsProcessInJob(process, job, out member) || !member) return null;
            var name = new StringBuilder(1024);
            var length = name.Capacity;
            return QueryFullProcessImageName(process, 0, name, ref length) ? name.ToString() : null;
        } finally { CloseHandle(process); }
    }
    static bool TempExecutable(string file, string pattern) {
        return file != null && file.StartsWith(Temp, StringComparison.OrdinalIgnoreCase) &&
            Regex.IsMatch(file.Substring(Temp.Length), pattern, RegexOptions.IgnoreCase);
    }
    static bool UninstallerCopy(string file) {
        return TempExecutable(file, @"^(?:[^\\]+\\)*(?:Un|[a-z]u_)\.exe$");
    }
    static bool Helper(string file) { return TempExecutable(file, @"^ns[0-9a-z]+\.tmp\\nextshell-ipdb-installer\.exe$"); }

    static void Prompt(IntPtr job, IntPtr h, int pid) {
        Check(Mode == "interactive", "unattended IP prompt");
        var labels = string.Join("\n", Children(h).Where(c => Class(c) == "Static").Select(Text));
        Check(labels.Contains("Remove this offline IP database?") && Regex.IsMatch(labels, @"[0-9]+(?:[.,][0-9]+)? MiB"),
            "unexpected IP prompt body");
        int index = Array.FindIndex(Libraries, name => labels.IndexOf(
            Path.Combine(InstallDir, "ipdb", name), StringComparison.OrdinalIgnoreCase) >= 0);
        Check(index >= 0 && (Choices[index] == "yes" || Choices[index] == "no"), "unexpected database prompt");
        string nameKey = "prompt-" + Libraries[index].Split('.')[0];
        Check(Reported.Add(nameKey), "duplicate database prompt");
        var no = Button(h, IDNO);
        var yes = Button(h, IDYES);
        Check(no != IntPtr.Zero && yes != IntPtr.Zero && ButtonText(no) == "No" && ButtonText(yes) == "Yes" &&
            (Message(h, DM_GETDEFID, IntPtr.Zero, IntPtr.Zero).ToInt64() & 0xFFFF) == IDNO, "expected Yes and default No");
        Shot(h, nameKey);
        Emit("prompt", Libraries[index], Choices[index], pid);
        Check(Console.ReadLine() == "go", "guest declined database action");
        var choice = Choices[index] == "yes" ? IDYES : IDNO;
        Click(job, h, pid, choice, choice == IDYES ? "Yes" : "No");
        for (int tries = 0; tries < 40 && IsWindow(h) && IsWindowVisible(h); tries++) Thread.Sleep(50);
        Check(!IsWindow(h) || !IsWindowVisible(h), "database prompt did not close after user choice");
        Emit("choice-posted", Libraries[index], Choices[index], pid);
    }

    static void Finish(IntPtr h, bool uninstalling) {
        foreach (var child in Children(h).Where(c => Class(c) == "Button")) {
            int style = GetWindowLong(child, -16) & 15;
            if (style != 2 && style != 3 && style != 5 && style != 6) continue;
            string label = ButtonText(child);
            if ((uninstalling && label.IndexOf("data", StringComparison.OrdinalIgnoreCase) >= 0) ||
                (!uninstalling && label.IndexOf("Run NextShell", StringComparison.OrdinalIgnoreCase) >= 0)) {
                Message(child, BM_SETCHECK, IntPtr.Zero, IntPtr.Zero);
                Check(Message(child, BM_GETCHECK, IntPtr.Zero, IntPtr.Zero) == IntPtr.Zero, "checkbox remains selected");
            } else if (Message(child, BM_GETCHECK, IntPtr.Zero, IntPtr.Zero) != IntPtr.Zero) {
                Check(!uninstalling && label.IndexOf("desktop shortcut", StringComparison.OrdinalIgnoreCase) >= 0,
                    "unknown selected installer checkbox");
            }
        }
    }

    static string Wizard(IntPtr job, IntPtr h, int pid, string previous) {
        if (Mode != "interactive" && Mode != "cancel" && Mode != "update") return previous;
        var labels = string.Join("\n", Children(h).Where(c => Class(c) == "Static").Select(Text));
        if ((Label == "in-use-2" || Label == "junction-3") && labels.Contains("Some IP databases could not be verified.")) {
            Check(Reported.Add("protected"), "duplicate protection warning");
            Shot(h, "protected");
            var buttons = Children(h).Where(c => Class(c) == "Button" && IsWindowEnabled(c)).ToArray();
            Check(buttons.Length == 1, "unexpected protection warning controls");
            Click(job, h, pid, GetDlgCtrlID(buttons[0]), "OK");
            Emit("wizard", "protection-warning", pid);
            return previous;
        }
        if (Mode == "cancel" && labels.IndexOf("Are you sure you want to quit", StringComparison.OrdinalIgnoreCase) >= 0) {
            Check(Reported.Add("cancel-confirm"), "duplicate cancel confirmation");
            Shot(h, "cancel-confirm");
            Click(job, h, pid, IDYES, "Yes");
            Emit("wizard", "cancel-confirm", pid);
            return "cancel-confirm";
        }
        var button = Button(h, IDOK);
        if (button == IntPtr.Zero) return previous;
        string action = ButtonText(button);
        string current = action + ":" + labels;
        if (current == previous) return previous;
        if (Mode == "cancel") {
            Check(labels.IndexOf("Welcome", StringComparison.OrdinalIgnoreCase) >= 0, "cancel probe did not reach welcome");
            Shot(h, "welcome");
            Click(job, h, pid, IDCANCEL, "Cancel");
            Emit("wizard", "cancel-welcome", pid);
            return current;
        }
        if (action == "Next >") {
            Check(labels.Contains("Welcome") || labels.Contains("Install Location") || labels.Contains("Start Menu Folder") ||
                labels.Contains("Installation Complete") || labels.Contains("Completed"),
                "unrecognized Next page (maintenance page was not operated)");
            if (labels.Contains("Install Location")) {
                Check(Children(h).Where(c => Class(c) == "Edit").Any(c => Same(Text(c), InstallDir)), "non-default installer directory");
            }
            if (labels.Contains("Welcome") && Reported.Add("welcome")) Shot(h, "welcome");
        } else if (action == "Install") {
            Check(!Uninstall && Children(h).Where(c => Class(c) == "Edit").Any(c => Same(Text(c), InstallDir)),
                "non-default install directory or unexpected Install page");
        } else if (action == "Uninstall") {
            Check(Uninstall && Children(h).Where(c => Class(c) == "Edit" || Class(c) == "Static")
                 .Any(c => Same(Text(c).Trim().TrimEnd('\\'), InstallDir)),
                "non-default uninstall directory or unexpected Uninstall page");
            Finish(h, true);
        } else if (action == "Finish" || action == "Close") {
            Finish(h, Uninstall);
            if (Reported.Add("finish")) Shot(h, "finish");
        } else {
            throw new InvalidOperationException("unrecognized installer wizard action");
        }
        Click(job, h, pid, IDOK, action);
        Emit("wizard", action, pid);
        return current;
    }

    static int[] JobPids(IntPtr job, IntPtr buffer) {
        uint size;
        Check(QueryInformationJobObject(job, 3, buffer, 4096, out size), "cannot inspect launcher job");
        int count = Marshal.ReadInt32(buffer, 4);
        Check(count >= 0 && count <= 500 && Marshal.ReadInt32(buffer) == count, "unexpected job process count");
        return Enumerable.Range(0, count).Select(i => Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt32()).ToArray();
    }

    static uint Run(string target, string switches) {
        var job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero, "cannot create launcher job");
        var buffer = Marshal.AllocHGlobal(4096);
        var run = new ProcessInfo();
        try {
            var limits = new ExtendedLimit();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)), "cannot limit launcher job");
            var start = new StartupInfo { Size = (uint)Marshal.SizeOf(typeof(StartupInfo)) };
            Check(CreateProcess(target, new StringBuilder("\"" + target + "\"" + switches), IntPtr.Zero, IntPtr.Zero,
                false, 4, IntPtr.Zero, Root, ref start, out run), "cannot launch verified installer");
            if (!AssignProcessToJobObject(job, run.Process)) {
                TerminateProcess(run.Process, 1);
                throw new InvalidOperationException("could not contain installer process");
            }
            Check(ResumeThread(run.Thread) != UInt32.MaxValue, "could not resume installer process");
            Emit("root-pid", run.Pid);
            var timer = Stopwatch.StartNew();
            string previous = null;
            while (true) {
                Check(timer.ElapsedMilliseconds < 45000, "installer or wizard timed out");
                var pids = JobPids(job, buffer);
                if (pids.Length == 0) break;
                var processes = pids.ToDictionary(pid => pid, pid => JobProcess(job, pid));
                foreach (var pair in processes) {
                    if (UninstallerCopy(pair.Value) && ProcessEvidence.Add("uninstaller-" + pair.Key)) Emit("process", "temp-uninstaller", pair.Key);
                    if (!Uninstall && Same(pair.Value, Path.Combine(InstallDir, "uninstall.exe")) &&
                        ProcessEvidence.Add("installed-uninstaller-" + pair.Key)) Emit("process", "installed-uninstaller", pair.Key);
                    if (Helper(pair.Value) && ProcessEvidence.Add("helper-" + pair.Key)) Emit("process", "ipdb-helper", pair.Key);
                }
                var windows = new List<Tuple<IntPtr, int>>();
                EnumWindows(delegate(IntPtr h, IntPtr _) {
                    int pid;
                    GetWindowThreadProcessId(h, out pid);
                    if (processes.ContainsKey(pid) && IsWindowVisible(h) && Class(h) == "#32770") windows.Add(Tuple.Create(h, pid));
                    return true;
                }, IntPtr.Zero);
                foreach (var window in windows) {
                    var image = processes[window.Item2];
                    int currentPid;
                    if (image == null || GetWindowThreadProcessId(window.Item1, out currentPid) == 0 ||
                        currentPid != window.Item2) continue;
                    var title = Text(window.Item1);
                    if (Reported.Add("dialog-"+title)) {
                        Emit("dialog", Path.GetFileName(image), title.Replace('\t',' ').Replace('\n',' '));
                    }
                    if (timer.ElapsedMilliseconds > 20000 && Reported.Add("delay-"+window.Item2))
                        Shot(window.Item1, "delay-"+window.Item2);
                    if (title == PromptTitle && Helper(image)) {
                        Prompt(job, window.Item1, window.Item2);
                        break;
                    }
                    if ((Same(image, target) || (Uninstall && UninstallerCopy(image))) &&
                        Regex.IsMatch(title.Trim(), @"^NextShell(?: 0\.1\.[123])? (?:Setup|Uninstall)(?:\s*[:\-].*)?$")) {
                        previous = Wizard(job, window.Item1, window.Item2, previous);
                    }
                }
                Thread.Sleep(75);
            }
            uint exit;
            Check(GetExitCodeProcess(run.Process, out exit), "cannot obtain installer exit code");
            return exit;
        } finally {
            if (run.Thread != IntPtr.Zero) CloseHandle(run.Thread);
            if (run.Process != IntPtr.Zero) CloseHandle(run.Process);
            CloseHandle(job);
            Marshal.FreeHGlobal(buffer);
        }
    }

    // Avoid matching localized reg.exe error messages. A denied read must fail.
    static int Registration(string[] args) {
        string key = args[3], field = args[4];
        bool install = key == @"Software\Microsoft\Windows\CurrentVersion\Uninstall\NextShell" && field == "*";
        Check(install || (key == @"Software\nextshell\NextShell" && field == "default") ||
            (key == @"Software\Microsoft\Windows\CurrentVersion\Run" && field == "NextShell") ||
            ((key == @"Software\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" ||
              key == @"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}") && field == "pv"),
            "unexpected registry query");
        using (var hive = RegistryKey.OpenBaseKey(args[1] == "HKLM" ? RegistryHive.LocalMachine : RegistryHive.CurrentUser,
            args[2] == "64" ? RegistryView.Registry64 : RegistryView.Registry32))
        using (var entry = hive.OpenSubKey(key, false)) {
            if (entry == null) return 3;
            var fields = install ? new[] { "DisplayName", "DisplayVersion", "InstallLocation", "UninstallString" } :
                new[] { field == "default" ? "" : field };
            foreach (var name in fields) {
                object data = entry.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                if (data == null && !install) return 3;
                Check(data is string && ((string)data).IndexOfAny(new[] {'\r','\n'}) < 0, "invalid registry value");
                Console.WriteLine("{0} REG_SZ {1}", name == "" ? "(Default)" : name, data);
            }
        }
        return 0;
    }

    static int Main(string[] args) {
        try {
            Console.OutputEncoding = new UTF8Encoding(false);
            Root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            Temp = Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\') + "\\";
            Check(args.Length == 5 && Same(Environment.UserName, "tester") &&
                Regex.IsMatch(Root, @"^C:\\vm-test\\NS012-[a-f0-9-]{36}$") && Process.GetCurrentProcess().SessionId != 0,
                "unexpected tester launch environment");
            if (args[0] == "registration") return Registration(args);
            if (args[0] == "hold") {
                Check(args[1] == Libraries[0], "invalid held file");
                string file = Path.Combine(InstallDir, "ipdb", args[1]);
                using (var held = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                    Emit("locked", args[1]);
                    Check(Console.ReadLine() == "release", "lock controller closed the pipe");
                }
                return 0;
            }
            Label = args[0]; Mode = args[1];
            Check(Regex.IsMatch(Label, "^[a-z0-9-]{1,45}$"), "invalid step label");
            Choices[0] = args[3]; Choices[1] = args[4];
            Check(Choices.All(c => c == "none" || c == "yes" || c == "no"), "invalid database selection");
            Uninstall = args[2] == "uninstall";
            Check(Uninstall || Regex.IsMatch(args[2], @"^NextShell_0\.1\.[123]_x64-(lite|full-ipdb)-setup\.exe$"), "invalid installer name");
            string target = Uninstall ? Path.Combine(InstallDir, "uninstall.exe") : Path.Combine(Root, args[2]);
            string switches;
            switch (Mode) {
                case "interactive": case "cancel": switches = ""; break;
                case "silent": switches = " /S"; break;
                case "write-failure": switches = " /S"; break;
                case "passive": switches = " /P"; break;
                case "silent-update": switches = " /S /UPDATE"; break;
                case "passive-update": switches = " /P /UPDATE"; break;
                case "silent-passive": switches = " /S /P"; break;
                case "silent-passive-update": switches = " /S /P /UPDATE"; break;
                case "update": switches = " /UPDATE"; break;
                case "wrong-folder": switches = " /S /D=" + Path.Combine(Root, "wrong-folder"); break;
                default: throw new InvalidOperationException("invalid installer mode");
            }
            Emit("exit", Run(target, switches));
            return 0;
        } catch (Exception error) {
            Emit("error", error.Message.Replace('\r', ' ').Replace('\n', ' ').Replace('\t', ' '));
            return 1;
        }
    }
}
