// This window must be usable before a WebView exists. Keep shell setup,
// component installation and drawing independent of the installed Agent tools.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace PaneTide.Display {
    internal sealed class Palette {
        public Color Panel, Text, Sub, Accent, OnAccent, Line, Error, Field, Hover;
        public readonly float Scale;
        public int U(float v) { return (int)Math.Round(v * Scale); }
        public Font Face(float px, bool bold = false) {
            return new Font("Microsoft YaHei UI", px * Scale, bold ? FontStyle.Bold : FontStyle.Regular,
                            GraphicsUnit.Pixel);
        }
        static Color Mix(Color a, Color b, int percent) {
            return Color.FromArgb(a.R + (b.R - a.R) * percent / 100, a.G + (b.G - a.G) * percent / 100,
                                  a.B + (b.B - a.B) * percent / 100);
        }
        public Palette(int index, float scale) {
            Scale = scale;
            // Values are generated from the same five palettes as the workspace.
            string[] row;
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Themes.txt")) using (
                var input = new StreamReader(stream)) {
                var entries = input.ReadToEnd().Trim().Split('\n');
                row = entries[index >= 0 && index < entries.Length ? index : 3].Trim().Split(' ');
            }
            Panel = ColorTranslator.FromHtml(row[0]);
            Text = ColorTranslator.FromHtml(row[1]);
            Sub = ColorTranslator.FromHtml(row[2]);
            Accent = ColorTranslator.FromHtml(row[3]);
            OnAccent = ColorTranslator.FromHtml(row[4]);
            Error = ColorTranslator.FromHtml(row[5]);
            Line = Mix(Panel, Text, 12);
            Field = Mix(Panel, Text, 3);
            Hover = Mix(Panel, Text, 7);
        }
        public static GraphicsPath Round(RectangleF rect, float r) {
            var p = new GraphicsPath();
            float d = Math.Min(2 * r, Math.Min(rect.Width, rect.Height));
            p.AddArc(rect.Left, rect.Top, d, d, 180, 90);
            p.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
            p.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            p.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
        public static void Fill(Graphics g, RectangleF r, float radius, Color color, Color edge) {
            if (r.Width < 1 || r.Height < 1) return;
            using (var p = Round(r, radius)) using (var brush = new SolidBrush(color)) using (var border =
                                                                                                  new Pen(edge)) {
                g.FillPath(brush, p);
                if (edge.A > 0) g.DrawPath(border, p);
            }
        }
        public void Folder(Graphics g, int x, int y, Color color) {
            using (var pen = new Pen(color, Math.Max(1, Scale * 1.2f))) {
                pen.LineJoin = LineJoin.Round;
                Point[] points = { new Point(x, y + U(2)),          new Point(x + U(5), y + U(2)),
                                   new Point(x + U(7), y + U(4)),   new Point(x + U(14), y + U(4)),
                                   new Point(x + U(14), y + U(13)), new Point(x, y + U(13)) };
                g.DrawPolygon(pen, points);
                g.DrawLine(pen, x, y + U(6), x + U(14), y + U(6));
            }
        }
        public void Label(Graphics g, string text, Rectangle area, float size, Color color, bool bold = false,
                          TextFormatFlags align = TextFormatFlags.Left) {
            using (var font = Face(size, bold)) {
                var flags = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine;
                // Do not combine PathEllipsis and EndEllipsis. Some renderers
                // ignore both and cut the actual destination out of view.
                if ((align & TextFormatFlags.PathEllipsis) != 0 && text != null && text.Length > 3) {
                    align &= ~TextFormatFlags.PathEllipsis;
                    if (TextRenderer.MeasureText(g, text, font, Size.Empty, flags).Width > area.Width - 3) {
                        int prefix = Math.Min(
                            text.Length, Math.Max(3, Math.Min(12, text.IndexOfAny(new[] { '/', '\\' }, 3) + 1)));
                        string start = text.Substring(0, prefix) + "…";
                        int left = 0, right = text.Length - prefix;
                        while (left < right) {
                            int len = (left + right + 1) / 2;
                            if (TextRenderer
                                    .MeasureText(g, start + text.Substring(text.Length - len), font, Size.Empty,
                                                 flags)
                                    .Width <= area.Width - 4)
                                left = len;
                            else right = len - 1;
                        }
                        int pos = text.Length - left;
                        if (pos < text.Length && Char.IsLowSurrogate(text[pos])) pos++;
                        if (text.Length - pos > 22) {
                            int slash = text.IndexOfAny(new[] { '/', '\\' }, pos);
                            if (slash >= 0 && text.Length - slash >= 13) pos = slash;
                        }
                        text = start + text.Substring(pos);
                    }
                }
                TextRenderer.DrawText(g, text, font, area, color,
                                      align | TextFormatFlags.VerticalCenter | flags |
                                          TextFormatFlags.EndEllipsis);
            }
        }
    }

    internal enum Kind {
        Plain,
        Primary,
        Close,
        Location,
        Toggle,
        Link
    }
    internal sealed class ActionButton : Button {
        readonly Palette p;
        public Kind Kind;
        public bool Open, Invalid, Download;
        bool hover, pressed;
        public ActionButton(Palette palette, Kind kind, string label, Action act) {
            p = palette;
            Kind = kind;
            Text = label;
            AccessibleName = label;
            SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer |
                         ControlStyles.AllPaintingInWmPaint,
                     true);
            BackColor = p.Panel;
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
            UseVisualStyleBackColor = false;
            Click += (s, e) => act();
        }
        protected override void OnMouseEnter(EventArgs e) {
            hover = true;
            Invalidate();
            base.OnMouseEnter(e);
        }
        protected override void OnMouseLeave(EventArgs e) {
            pressed = hover = false;
            Invalidate();
            base.OnMouseLeave(e);
        }
        protected override void OnMouseDown(MouseEventArgs e) {
            pressed = true;
            Invalidate();
            base.OnMouseDown(e);
        }
        protected override void OnMouseUp(MouseEventArgs e) {
            pressed = false;
            Invalidate();
            base.OnMouseUp(e);
        }
        protected override void OnPaint(PaintEventArgs e) {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Kind == Kind.Link ? p.Field : p.Panel);
            bool primary = Kind == Kind.Primary;
            bool active = (hover || pressed) && Enabled;
            Color fg =
                primary ? p.OnAccent
                        : (Kind == Kind.Location || Kind == Kind.Close || Kind == Kind.Toggle ? p.Sub : p.Text);
            Color fill = primary                                      ? p.Accent
                         : active                                     ? p.Hover
                         : Kind == Kind.Location || Kind == Kind.Link ? p.Field
                                                                      : p.Panel;
            Color line = Invalid                                       ? p.Error
                         : Focused && ShowFocusCues                    ? p.Accent
                         : Kind == Kind.Plain || Kind == Kind.Location ? p.Line
                                                                       : Color.Transparent;
            Palette.Fill(g, new RectangleF(0.5f, 0.5f, Width - 1.2f, Height - 1.2f), p.U(9), fill, line);
            if (primary && active)
                Palette.Fill(g, new RectangleF(1, 1, Width - 2, Height - 2), p.U(9), Color.FromArgb(30, fg),
                             Color.Transparent);
            int cx = Width / 2, cy = Height / 2, d = p.U(4);
            using (var pen = new Pen(fg, Math.Max(1.1f, p.Scale * 1.25f))) {
                pen.StartCap = pen.EndCap = LineCap.Round;
                if (Kind == Kind.Close) {
                    g.DrawLine(pen, cx - d, cy - d, cx + d, cy + d);
                    g.DrawLine(pen, cx + d, cy - d, cx - d, cy + d);
                    return;
                }
                if (Kind == Kind.Location) {
                    p.Folder(g, p.U(14), cy - p.U(7), fg);
                    p.Label(g, Text, new Rectangle(p.U(36), 0, Width - p.U(74), Height), 13, fg, false,
                            TextFormatFlags.PathEllipsis);
                    cx = Width - p.U(20);
                    g.DrawLines(pen, new[] { new Point(cx - d / 2, cy - d), new Point(cx + d / 2, cy),
                                             new Point(cx - d / 2, cy + d) });
                    return;
                }
                if (Kind == Kind.Toggle) {
                    cx = p.U(8);
                    g.DrawLines(pen, Open ? new[] { new Point(cx - d, cy - d / 2), new Point(cx, cy + d / 2),
                                                    new Point(cx + d, cy - d / 2) }
                                          : new[] { new Point(cx - d / 2, cy - d), new Point(cx + d / 2, cy),
                                                    new Point(cx - d / 2, cy + d) });
                    p.Label(g, Text, new Rectangle(p.U(21), 0, Width - p.U(21), Height), 12, fg);
                    return;
                }
                if (Download) {
                    cx = p.U(22);
                    g.DrawLine(pen, cx, cy - p.U(6), cx, cy + p.U(2));
                    g.DrawLines(pen, new[] { new Point(cx - d, cy - 1), new Point(cx, cy + p.U(3)),
                                             new Point(cx + d, cy - 1) });
                    g.DrawLines(
                        pen, new[] { new Point(cx - p.U(6), cy + p.U(3)), new Point(cx - p.U(6), cy + p.U(6)),
                                     new Point(cx + p.U(6), cy + p.U(6)), new Point(cx + p.U(6), cy + p.U(3)) });
                }
            }
            int shift = Download ? p.U(20) : 0;
            p.Label(g, Text, new Rectangle(shift, 0, Width - shift, Height), Kind == Kind.Link ? 12 : 13, fg,
                    primary, TextFormatFlags.HorizontalCenter);
        }
    }

    internal class Card : Form {
        internal readonly Palette P;
        protected readonly ToolTip Help = new ToolTip { InitialDelay = 380, ReshowDelay = 140 };
        [DllImport("user32.dll")]
        static extern bool ReleaseCapture();
        [DllImport("user32.dll")]
        static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wp, IntPtr lp);
        protected override void OnMouseDown(MouseEventArgs e) {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left && Environment.OSVersion.Platform == PlatformID.Win32NT) {
                ReleaseCapture();
                SendMessage(Handle, 0x00A1, (IntPtr)2, IntPtr.Zero);
            }
        }
        public int U(float px) { return P.U(px); }
        public Rectangle Box(float x, float y, float w, float h) { return new Rectangle(U(x), U(y), U(w), U(h)); }
        public Card(Palette p) {
            P = p;
            DoubleBuffered = true;
            BackColor = p.Panel;
            ForeColor = p.Text;
            FormBorderStyle = FormBorderStyle.None;
            Text = "PaneTide";
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.CenterScreen;
            Font = p.Face(13);
            if (Environment.OSVersion.Platform == PlatformID.Win32NT)
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        protected override CreateParams CreateParams {
            get {
                var cp = base.CreateParams;
                cp.ClassStyle |= 0x20000;
                return cp;
            }
        }
        public void ResizeCard(int width, int height) {
            if (ClientSize.Width == U(width) && ClientSize.Height == U(height)) return;
            int before = Height;
            ClientSize = new Size(U(width), U(height));
            if (Visible) Top = Math.Max(Screen.FromControl(this).WorkingArea.Top, Top + (before - Height) / 2);
            using (var shape = Palette.Round(new RectangleF(0, 0, Width, Height), U(20))) {
                var old = Region;
                Region = new Region(shape);
                if (old != null) old.Dispose();
            }
        }
        protected ActionButton Add(Kind type, string label, Action handler) {
            var button = new ActionButton(P, type, label, handler);
            Controls.Add(button);
            return button;
        }
        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var line = new Pen(P.Line, Math.Max(1, P.Scale))) using (
                var r = Palette.Round(new RectangleF(.5f, .5f, Width - 1.2f, Height - 1.2f), U(20)))
                e.Graphics.DrawPath(line, r);
        }
        protected override void Dispose(bool disposing) {
            if (disposing) Help.Dispose();
            base.Dispose(disposing);
        }
    }
}
