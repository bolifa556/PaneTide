using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Windows.Forms;

namespace PaneTide.Display {
    // Same path semantics as PaneTide's folder picker. Navigation does not
    // create the target or download anything.
    internal sealed class DisplayFolder : Card {
        readonly TextBox address, name;
        readonly ListBox folders;
        readonly ActionButton create, choose, up, back;
        readonly System.Collections.Generic.Stack<string> history =
            new System.Collections.Generic.Stack<string>();
        string current, error;
        public string Selection { get; private set; }
        public DisplayFolder(Palette p, string path) : base(p) {
            Text = "选择安装位置";
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            ResizeCard(552, 434);
            Add(Kind.Close, "关闭", () => Close()).Bounds = Box(504, 11, 32, 32);
            back = Add(Kind.Plain, "←", () => {
                if (history.Count > 0) Navigate(history.Pop(), false);
            });
            back.Bounds = Box(21, 58, 33, 32);
            back.AccessibleName = "返回";
            up = Add(Kind.Plain, "↑", () => Navigate(Directory.GetParent(current)?.FullName ?? ""));
            up.Bounds = Box(61, 58, 33, 32);
            up.AccessibleName = "上一级";
            address = Entry("文件夹路径");
            address.Bounds = Box(116, 64, 400, 23);
            address.KeyDown += (s, e) => {
                if (e.KeyCode != Keys.Enter) return;
                e.SuppressKeyPress = true;
                Navigate(address.Text.Trim().Trim('"'));
            };
            folders = new ListBox { Bounds = Box(22, 102, 508, 222),
                                    BorderStyle = BorderStyle.None,
                                    BackColor = P.Panel,
                                    ForeColor = P.Text,
                                    DrawMode = DrawMode.OwnerDrawFixed,
                                    IntegralHeight = false,
                                    ItemHeight = U(36),
                                    AccessibleName = "文件夹" };
            folders.DrawItem += DrawFolder;
            folders.SelectedIndexChanged += (s, e) => UpdateSelection();
            folders.DoubleClick += (s, e) => OpenFolder();
            folders.KeyDown += (s, e) => {
                if (e.KeyCode == Keys.Enter) {
                    e.SuppressKeyPress = true;
                    OpenFolder();
                }
                if (e.KeyCode == Keys.Back && up.Enabled) {
                    e.SuppressKeyPress = true;
                    up.PerformClick();
                }
            };
            Controls.Add(folders);
            name = Entry("新文件夹名称");
            name.Bounds = Box(33, 338, 480, 24);
            name.KeyDown += (s, e) => {
                if (e.KeyCode == Keys.Enter) {
                    e.SuppressKeyPress = true;
                    MakeDirectory();
                }
            };
            create = Add(Kind.Plain, "新建文件夹", () => {
                NewMode(true);
                name.Focus();
            });
            create.Bounds = Box(21, 377, 103, 35);
            Add(Kind.Plain, "取消", () => {
                if (name.Visible) NewMode(false);
                else Close();
            }).Bounds = Box(374, 377, 70, 35);
            choose = Add(Kind.Primary, "选择", () => {
                if (name.Visible) {
                    MakeDirectory();
                    return;
                }
                if (address.Text.Trim() != current) {
                    Navigate(address.Text.Trim().Trim('"'));
                    if (error != null) return;
                }
                if (Selection != null) {
                    DialogResult = DialogResult.OK;
                    Close();
                }
            });
            choose.Bounds = Box(454, 377, 76, 35);
            KeyPreview = true;
            KeyDown += (s, e) => {
                if (e.KeyCode == Keys.Escape) {
                    if (name.Visible) NewMode(false);
                    else Close();
                }
            };
            string folder = Directory.GetParent(path)?.FullName;
            while (!String.IsNullOrEmpty(folder) && !Directory.Exists(folder))
                folder = Directory.GetParent(folder)?.FullName;
            Navigate(folder ?? "", false);
        }
        TextBox Entry(string label) {
            var b = new TextBox { AccessibleName = label, BackColor = P.Field, ForeColor = P.Text,
                                  BorderStyle = BorderStyle.None };
            Controls.Add(b);
            return b;
        }
        void OpenFolder() {
            if (folders.SelectedItem is string dir) Navigate(dir);
        }
        void DrawFolder(object sender, DrawItemEventArgs e) {
            if (e.Index < 0) return;
            string full = (string)folders.Items[e.Index];
            var title = String.IsNullOrEmpty(current) ? full : Path.GetFileName(full);
            var g = e.Graphics;
            var r = e.Bounds;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            using (var fill = new SolidBrush(P.Panel)) g.FillRectangle(fill, r);
            if ((e.State & DrawItemState.Selected) != 0) Palette.Fill(g, r, U(8), P.Hover, Color.Transparent);
            P.Folder(g, r.Left + U(10), r.Top + U(10), P.Sub);
            P.Label(g, title, new Rectangle(r.Left + U(35), r.Top, r.Width - U(64), r.Height), 13, P.Text);
            P.Label(g, "›", new Rectangle(r.Right - U(24), r.Top, U(19), r.Height), 16, P.Sub);
        }
        void NewMode(bool on) {
            name.Visible = on;
            create.Enabled = !on && !String.IsNullOrEmpty(current);
            choose.Text = choose.AccessibleName = on ? "创建" : "选择";
            if (on) {
                name.Clear();
                error = null;
                choose.Enabled = true;
            } else UpdateSelection();
            Invalidate();
        }
        void UpdateSelection() {
            var path = folders.SelectedItem as string ?? current;
            Selection = String.IsNullOrEmpty(path) ? null : Installer.Select(path);
            error = null;
            choose.Enabled = Selection != null;
            Invalidate();
        }
        void MakeDirectory() {
            var leaf = name.Text.Trim();
            if (leaf.Length == 0 || leaf.EndsWith(".") || leaf.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) {
                error = "请输入有效的文件夹名称";
                Invalidate();
                return;
            }
            try {
                var path = Path.Combine(current, leaf);
                if (Directory.Exists(path)) {
                    error = "此文件夹已存在";
                    Invalidate();
                    return;
                }
                Directory.CreateDirectory(path);
                Navigate(path);
            } catch (Exception) {
                error = "无法创建文件夹，请检查权限";
                Invalidate();
            }
        }
        void Navigate(string path, bool remember = true) {
            try {
                if (path.StartsWith(@"\\") || path.StartsWith("//")) throw new IOException();
                if (path != "" && !Path.IsPathRooted(path)) path = Path.Combine(current ?? "", path);
                if (path != "") {
                    path = new DirectoryInfo(path).FullName;
                    if (Environment.OSVersion.Platform == PlatformID.Win32NT &&
                        new DriveInfo(Path.GetPathRoot(path)).DriveType == DriveType.Network)
                        throw new IOException();
                }
                var list = path == ""
                               ? DriveInfo.GetDrives()
                                     .Where(d => (d.DriveType == DriveType.Fixed ||
                                                  d.DriveType == DriveType.Removable) &&
                                                 d.IsReady)
                                     .Select(d => d.RootDirectory.FullName)
                                     .ToArray()
                               : new DirectoryInfo(path)
                                     .EnumerateDirectories()
                                     .Where(d => (d.Attributes & (FileAttributes.Hidden | FileAttributes.System |
                                                                  FileAttributes.ReparsePoint)) == 0)
                                     .Select(d => d.FullName)
                                     .OrderBy(s => s, StringComparer.CurrentCultureIgnoreCase)
                                     .ToArray();
                if (remember && current != null && path != current) history.Push(current);
                current = address.Text = path;
                back.Enabled = history.Count > 0;
                up.Enabled = current != "";
                folders.BeginUpdate();
                folders.Items.Clear();
                folders.Items.AddRange(list);
                folders.SelectedIndex = -1;
                folders.EndUpdate();
                NewMode(false);
                folders.Focus();
                Invalidate();
            } catch (Exception) {
                if (current == null && path != "") {
                    Navigate("", false);
                    return;
                }
                error = "无法打开此文件夹，请检查路径和权限。";
                choose.Enabled = false;
                Invalidate();
            }
        }
        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            var g = e.Graphics;
            P.Label(g, "选择安装位置", Box(22, 14, 400, 28), 16, P.Text, true);
            Palette.Fill(g, Box(103, 58, 427, 32), U(8), P.Field, P.Line);
            if (folders.Items.Count == 0)
                P.Label(g, "此文件夹为空", Box(22, 193, 508, 36), 13, P.Sub, false,
                        TextFormatFlags.HorizontalCenter);
            if (name.Visible) {
                Palette.Fill(g, Box(21, 330, 509, 34), U(8), P.Field, error == null ? P.Line : P.Error);
                if (error != null) P.Label(g, error, Box(137, 377, 228, 35), 12, P.Error);
            } else if (error != null) P.Label(g, error, Box(22, 329, 508, 32), 13, P.Error);
            else
                P.Label(g, Selection ?? "选择磁盘", Box(22, 329, 508, 32), 12, P.Sub, false,
                        TextFormatFlags.PathEllipsis);
        }
    }
}
