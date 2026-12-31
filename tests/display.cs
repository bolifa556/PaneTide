// Build with Display*.cs and -main:DisplayChecks. Test hooks are never built
// into the shipped installer, and tests never write to an existing runtime.
using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;
using PaneTide.Display;

public static class DisplayChecks {
    static void Check(bool ok, string reason) {
        if (!ok) throw new Exception(reason);
    }
    static void Throws<T>(Action f)
        where T : Exception {
        try {
            f();
        } catch (T) {
            return;
        }
        throw new Exception("Missing " + typeof(T).Name);
    }
    static void CheckFiles(string root) {
        var setup = new Installer(CancellationToken.None, (s, n) => {});
        var dest = Installer.Select(root);
        Check(Installer.Select(dest) == dest, "nested the component twice");
        Directory.CreateDirectory(dest);
        Check(Installer.Replaceable(dest), "empty target");
        var own = Path.Combine(dest, "own.txt");
        File.WriteAllText(own, "unchanged");
        Check(!Installer.Replaceable(dest), "user file in target");
        Throws<Problem>(() => Installer.Commit(root, dest, root));
        Check(File.ReadAllText(own) == "unchanged", "overwrote a file");
        Throws<InvalidDataException>(() => setup.Verify(own));
        Throws<EndOfStreamException>(() => setup.Transfer(new MemoryStream(new byte[1024]), Stream.Null));
        long end = Installer.Pin.bytes;
        string range = "bytes " + (end - 4) + "-" + (end - 1) + "/" + end;
        Check(Installer.ValidRange(range, end - 4) && !Installer.ValidRange(range, end - 5) &&
              !Installer.ValidRange(null, end - 4), "wrong partial range");
        using (var tail = File.Create(Path.Combine(root, "partial.bin"))) {
            tail.Position = end - 4;
            setup.Transfer(new MemoryStream(new byte[4]), tail);
            Check(tail.Length == end, "partial transfer");
            Throws<InvalidDataException>(() => setup.Transfer(new MemoryStream(new byte[1]), tail));
        }
        var cancelled = new Installer(new CancellationToken(true), (s, n) => {});
        Throws<OperationCanceledException>(() => cancelled.Transfer(new MemoryStream(), Stream.Null));
        Throws<OperationCanceledException>(() => cancelled.Verify(own));
        File.Delete(own);
        File.WriteAllText(Path.Combine(dest, ".panetide-cab"), Installer.Pin.sha256);
        Check(Installer.Replaceable(dest), "repair allowed");
        var backup = Path.Combine(root, "backup");
        Throws<DirectoryNotFoundException>(() => Installer.Commit(Path.Combine(root, "missing"), dest, backup));
        Check(Directory.Exists(dest) && !Directory.Exists(backup), "failed swap must restore original");
        Directory.CreateDirectory(Path.Combine(root, "good"));
        Installer.Commit(Path.Combine(root, "good"), dest, backup);
        Check(Directory.Exists(dest) && Directory.Exists(backup), "replacement");
        Console.WriteLine("Display installer: paths, conflict, invalid hash, short response, cancellation, " +
                          "repair and rollback passed.");
    }
    static string output;
    static void Snapshot(Card card, string name) {
        card.Show();
        Application.DoEvents();
        card.Refresh();
        Application.DoEvents();
        var r = card.RectangleToScreen(card.ClientRectangle);
        Check(
            card.Controls.Cast<Control>().Where(c => c.Visible).All(c => card.ClientRectangle.Contains(c.Bounds)),
            "out of bounds " + name);
        using (var canvas = new Bitmap(r.Width, r.Height)) {
            using (var g = Graphics.FromImage(canvas)) g.CopyFromScreen(r.Location, Point.Empty, r.Size);
            canvas.Save(Path.Combine(output, name + ".png"), System.Drawing.Imaging.ImageFormat.Png);
        }
    }
    [STAThread]
    public static void Main(string[] args) {
        string root = Path.Combine(Path.GetTempPath(), "pt-display-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try {
            CheckFiles(root);
            if (args.Length >= 3) {
                new Installer(CancellationToken.None, (s, n) => {}).Verify(args[1]);
                Installer.Validate(args[2]);
                Console.WriteLine("Verified pinned Microsoft CAB and " + Installer.Pin.files.Count +
                                  " extracted files");
            }
            if (args.Length < 1) return;
            output = args[0];
            Directory.CreateDirectory(output);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            foreach (float scale in new float[] { 1, 1.5f }) {
                foreach (int theme in new int[] { 3, 4, 2, 0, 1 }) {
                    string label = theme + "-" + (int)(scale * 100);
                    var p = new Palette(theme, scale);
                    using (var card = new DisplayWindow(p, "install", @"D:\Apps\PaneTide\runtime\WebView2")) {
                        Snapshot(card, label + "-install");
                        card.Bytes = Installer.Pin.bytes * 62 / 100;
                        card.Stage = Step.Download;
                        card.LayoutCard();
                        Snapshot(card, label + "-progress");
                        if (theme == 0 || theme == 3) {
                            card.Stage = Step.Verify;
                            card.LayoutCard();
                            Snapshot(card, label + "-verify");
                            card.Stage = Step.Expand;
                            card.LayoutCard();
                            Snapshot(card, label + "-expand");
                        }
                        card.Destination =
                            @"D:\Work\Workspaces\Release Candidate\Local 使用示例\PaneTide\runtime\WebView2";
                        card.ShowError(new Problem("安装位置不可用", "此位置无法写入，请选择其他文件夹。",
                                                   "Access denied", true),
                                       Step.Ready);
                        Snapshot(card, label + "-location");
                        card.ShowError(new Problem("下载未完成", "请检查网络连接后重试。", "Timeout"),
                                       Step.Download);
                        card.Controls.OfType<ActionButton>().First(b => b.Kind == Kind.Toggle).PerformClick();
                        Snapshot(card, label + "-network");
                    }
                    if (theme == 1 || theme == 3) {
                        using (var card = new DisplayWindow(p, "repair", @"D:\Apps\PaneTide\runtime\WebView2"))
                            Snapshot(card, label + "-repair");
                        using (var picker = new DisplayFolder(p, Installer.Select(root)))
                            Snapshot(picker, label + "-folder");
                    }
                }
            }
            Console.WriteLine("Display windows: all themes, two DPI scales, setup, failures, progress, details " +
                              "and folder selection passed.");
        } finally {
            Directory.Delete(root, true);
        }
    }
}
