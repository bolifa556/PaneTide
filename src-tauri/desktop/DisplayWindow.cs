using System.Globalization;
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace PaneTide.Display {
    internal sealed class DisplayWindow : Card {
        readonly string mode;
        readonly Bitmap icon;
        readonly ActionButton close, location, primary, secondary, toggle, copy;
        string detailsText, failureStep;
        internal string Destination;
        internal Problem Issue;
        internal Step Stage;
        internal long Bytes;
        int top;
        CancellationTokenSource cancel;
        bool leaving, done;
        bool Running {
            get { return Stage != Step.Ready; }
        }
        string Action {
            get {
                return Issue != null      ? (Issue.Pick                      ? "更改位置"
                                             : Issue.Title == "组件校验失败" ? "重新下载"
                                                                             : "重试")
                       : mode == "update" ? "下载并更新"
                       : mode == "repair" ? "修复并启动"
                                          : "安装并启动";
            }
        }
        string Heading {
            get {
                switch (Stage) {
                case Step.Download:
                    return "正在下载显示组件";
                case Step.Verify:
                    return "正在校验安装包";
                case Step.Expand:
                    return "正在解压显示组件";
                case Step.Permissions:
                case Step.Commit:
                    return "正在安装显示组件";
                case Step.Cancel:
                    return "正在取消";
                }
                if (Issue != null) return Issue.Title;
                return mode == "repair" ? "修复显示组件" : mode == "update" ? "更新显示组件" : "安装显示组件";
            }
        }
        internal DisplayWindow(Palette palette, string mode, string path) : base(palette) {
            this.mode = mode;
            Destination = path;
            using (var data = Assembly.GetExecutingAssembly().GetManifestResourceStream("Icon.png")) using (
                var source = Image.FromStream(data)) icon = new Bitmap(source);
            close = Add(Kind.Close, "关闭", () => Close());
            location = Add(Kind.Location, "选择安装位置", Choose);
            toggle = Add(Kind.Toggle, "查看详细信息", () => {
                toggle.Open = !toggle.Open;
                LayoutCard();
            });
            copy = Add(Kind.Link, "复制详情", () => {
                try {
                    Clipboard.SetText(detailsText);
                    copy.Text = "已复制";
                } catch (ExternalException) {
                    copy.Text = "复制失败";
                }
            });
            secondary = Add(Kind.Plain, "退出", () => {
                if (!Running) Close();
                else Stop(false);
            });
            primary = Add(Kind.Primary, "安装并启动", () => {
                if (Issue != null && Issue.Pick) Choose();
                else StartInstall();
            });
            KeyPreview = true;
            KeyDown += (s, e) => {
                if (e.KeyCode == Keys.Escape) {
                    e.Handled = true;
                    if (Running) Stop(false);
                    else Close();
                }
            };
            FormClosing += (s, e) => {
                if (!done && Running) {
                    e.Cancel = true;
                    Stop(true);
                }
            };
            var hint = new Label { Text = "ⓘ",
                                   TextAlign = ContentAlignment.MiddleCenter,
                                   Bounds = Box(81, 172, 16, 21),
                                   ForeColor = P.Sub,
                                   BackColor = P.Panel,
                                   Font = P.Face(13),
                                   Name = "hint",
                                   AccessibleName = "安装位置说明" };
            Help.SetToolTip(hint, "在所选位置新建 WebView2 文件夹。");
            Controls.Add(hint);
            LayoutCard();
        }
        protected override void Dispose(bool disposing) {
            if (disposing) {
                icon.Dispose();
            }
            base.Dispose(disposing);
        }
        void Choose() {
            using (var picker = new DisplayFolder(P, Destination)) {
                if (picker.ShowDialog(this) != DialogResult.OK) return;
                Destination = picker.Selection;
            }
            Issue = null;
            toggle.Open = false;
            LayoutCard();
            primary.Focus();
        }
        void Stop(bool exit) {
            leaving |= exit;
            if (Stage == Step.Commit || cancel == null || cancel.IsCancellationRequested) return;
            Stage = Step.Cancel;
            LayoutCard();
            cancel.Cancel();
        }
        void MoveTo(Step stage, long size) {
            if (IsDisposed || cancel == null || cancel.IsCancellationRequested) return;
            bool changed = stage != Stage;
            Stage = stage;
            Bytes = size;
            if (changed) LayoutCard();
            else Invalidate(Box(22, 163, 350, 74));
        }
        async void StartInstall() {
            if (Running || cancel != null) return;
            cancel = new CancellationTokenSource();
            leaving = false;
            Issue = null;
            toggle.Open = false;
            MoveTo(Step.Download, 0);
            string target = Destination;
            Step last = Step.Ready;
            try {
                var worker = new Installer(cancel.Token, (s, n) => {
                    last = s;
                    BeginInvoke((Action)(() => MoveTo(s, n)));
                });
                await Task.Run(() => worker.Install(target));
                done = true;
                DialogResult = DialogResult.OK;
            } catch (OperationCanceledException) {
            } catch (Problem ex) {
                ShowError(ex, last);
            } catch (Exception ex) {
                ShowError(new Problem("安装未完成", "请重试或更改安装位置。", ex.Message), last);
            } finally {
                cancel.Dispose();
                cancel = null;
                Stage = Step.Ready;
                if (done || leaving) Close();
                else {
                    LayoutCard();
                    primary.Focus();
                }
            }
        }
        internal void ShowError(Problem error, Step failedAt) {
            Issue = error;
            Stage = Step.Ready;
            string stage = failedAt == Step.Download      ? "下载"
                           : failedAt == Step.Verify      ? "校验文件"
                           : failedAt == Step.Ready       ? "检查安装位置"
                           : failedAt == Step.Permissions ? "设置读取权限"
                                                          : "解压与安装";
            failureStep = stage;
            detailsText =
                String.Join(Environment.NewLine,
                            new[] { "组件    Microsoft WebView2 " + Installer.Pin.version, "阶段    " + stage,
                                    "位置    " + Destination, "原因    " + error.Message });
            copy.Text = "复制详情";
            toggle.Open = false;
            LayoutCard();
        }
        internal void LayoutCard() {
            SuspendLayout();
            bool issue = Issue != null, choose = !Running && (!issue || Issue.Pick);
            bool details = issue && toggle.Open;
            bool repair = mode == "repair" && !Running && !issue;
            top = repair ? 201 : 173;
            int h = Running ? 326 : choose ? top + 152 : 292;
            if (issue && choose) h += 55;
            if (details) h += 137;
            ResizeCard(396, h);
            close.Bounds = Box(350, 12, 32, 32);
            location.Visible = choose;
            location.Bounds = Box(25, top + 27, 346, 42);
            location.Text = Destination;
            Help.SetToolTip(location, Destination);
            location.Invalid = issue;
            Controls["hint"].Visible = choose;
            Controls["hint"].Top = U(top - 2);
            int errorY = choose ? top + 78 : top;
            toggle.Visible = issue;
            toggle.Bounds = Box(41, errorY + 23, 136, 26);
            copy.Visible = details;
            Help.SetToolTip(copy, detailsText);
            copy.Bounds = Box(278, errorY + 147, 80, 27);
            primary.Visible = !Running;
            primary.Text = primary.AccessibleName = Action;
            primary.Download = !issue && mode != "repair";
            int width = primary.Download ? 118 : Action.Length > 2 ? 105 : 68;
            primary.Bounds = Box(371 - width, h - 61, width, 36);
            secondary.Text = secondary.AccessibleName = Running
                                                            ? (Stage == Step.Download ? "取消下载" : "取消安装")
                                                        : mode == "update" ? "稍后再说"
                                                                           : "退出";
            secondary.Enabled = Stage != Step.Cancel && Stage != Step.Commit;
            int secondaryWidth = secondary.Text.Length > 2 ? 90 : 58;
            secondary.Bounds = Box(371 - (Running ? 0 : width + 10) - secondaryWidth, h - 61, secondaryWidth, 36);
            AcceptButton = Running ? null : primary;
            AccessibleName = Heading;
            AccessibleDescription = Issue != null
                                        ? Issue.Summary + (toggle.Open ? Environment.NewLine + detailsText : "")
                                        : Destination;
            ResumeLayout();
            Invalidate(true);
        }
        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(icon, Box(170, 29, 56, 56));
            P.Label(g, Heading, Box(30, 98, 336, 30), 19, P.Text, true, TextFormatFlags.HorizontalCenter);
            string label = "Microsoft WebView2";
            if (!Running) label += "  ·  下载约 " + Installer.Pin.MiB + " MB";
            P.Label(g, label, Box(25, 133, 346, 22), 13, P.Sub, false, TextFormatFlags.HorizontalCenter);
            if (Running) {
                double ratio = Stage == Step.Download ? (double)Bytes / Installer.Pin.bytes : 1;
                Palette.Fill(g, Box(25, 184, 346, 5), U(3), P.Hover, Color.Transparent);
                if (ratio > 0)
                    Palette.Fill(g, Box(25, 184, (float)(346 * ratio), 5), U(3), P.Accent, Color.Transparent);
                if (Stage == Step.Download) {
                    string amount = (Bytes / 1048576d).ToString("0.#") + " MB / " + Installer.Pin.MiB + " MB";
                    P.Label(g, amount, Box(25, 197, 260, 23), 12, P.Sub);
                    P.Label(g, (int)Math.Round(100 * ratio) + "%", Box(297, 197, 74, 23), 12, P.Sub, false,
                            TextFormatFlags.Right);
                }
                P.Folder(g, U(25), U(237), P.Sub);
                P.Label(g, Destination, Box(45, 233, 326, 23), 12, P.Sub, false, TextFormatFlags.PathEllipsis);
                return;
            }
            if (mode == "repair" && Issue == null)
                P.Label(g, "原组件已不可用。聊天和草稿会保留。", Box(25, 163, 346, 23), 13, P.Sub);
            if (location.Visible) {
                P.Label(g, "安装位置", Box(25, top, 80, 20), 13, P.Text, true);
                string space = (Math.Ceiling(Installer.Pin.Required / 107374182.4) / 10)
                                   .ToString("0.0", CultureInfo.InvariantCulture);
                P.Label(g, "需预留 " + space + " GB", Box(206, top, 165, 20), 12, P.Sub, false,
                        TextFormatFlags.Right);
            }
            if (Issue != null) {
                int y = location.Visible ? top + 78 : top;
                using (var pen = new Pen(P.Error, Math.Max(1, P.Scale * 1.25f))) {
                    g.DrawEllipse(pen, Box(25, y + 4, 13, 13));
                    g.DrawLine(pen, U(31.5f), U(y + 7), U(31.5f), U(y + 11));
                    g.DrawLine(pen, U(31.5f), U(y + 13), U(31.5f), U(y + 14));
                }
                P.Label(g, Issue.Summary, Box(45, y, 326, 22), 13, P.Error);
                if (toggle.Open) {
                    Palette.Fill(g, Box(25, y + 55, 346, 125), U(10), P.Field, Color.Transparent);
                    string[] keys = { "组件", "阶段", "位置", "原因" };
                    string[] values = { "Microsoft WebView2 " + Installer.Pin.version, failureStep, Destination,
                                        Issue.Message };
                    for (int i = 0; i < keys.Length; i++) {
                        int line = y + 65 + 20 * i;
                        P.Label(g, keys[i], Box(38, line, 46, 20), 12, P.Sub);
                        P.Label(g, values[i], Box(88, line, 273, 20), 12, P.Text, false,
                                i == 2 ? TextFormatFlags.PathEllipsis : TextFormatFlags.Left);
                    }
                }
            }
        }

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [STAThread]
        public static int Main(string[] args) {
            if (args.Length != 3 || !Int32.TryParse(args[1], out var theme)) return 1;
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            float dpi;
            using (var g = Graphics.FromHwnd(IntPtr.Zero)) dpi = g.DpiX / 96f;
            var area = Screen.PrimaryScreen.WorkingArea;
            dpi = Math.Min(dpi, Math.Min((area.Height - 8) / 517f, (area.Width - 8) / 552f));
            using (var w = new DisplayWindow(new Palette(theme, dpi), args[0], args[2])) {
                if (w.ShowDialog() != DialogResult.OK) return 2;
                byte[] result = Encoding.UTF8.GetBytes(w.Destination);
                using (var output = Console.OpenStandardOutput()) output.Write(result, 0, result.Length);
                return 0;
            }
        }
    }
}
