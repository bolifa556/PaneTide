// Windows 10/11. This .NET Framework helper is started only when the official
// runtime loader cannot find a usable display engine. No system installer.
using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Net;
using System.Globalization;
using System.Web.Script.Serialization;

namespace PaneTide.Display {
    internal enum Step {
        Ready,
        Download,
        Verify,
        Expand,
        Permissions,
        Commit,
        Cancel
    }
    internal sealed class Problem : Exception {
        public readonly string Title, Summary;
        public readonly bool Pick;
        public Problem(string title, string summary, string detail, bool pick = false) : base(detail) {
            Title = title;
            Summary = summary;
            Pick = pick;
        }
    }

    internal sealed class Release {
        public string version { get; set; }
        public string sha256 { get; set; }
        public string url { get; set; }
        public long bytes { get; set; }
        public Dictionary<string, long> files { get; set; }
        public static Release Read() {
            using (var data = Assembly.GetExecutingAssembly().GetManifestResourceStream("WebView2.json")) using (
                var reader = new StreamReader(data)) return new JavaScriptSerializer()
                .Deserialize<Release>(reader.ReadToEnd());
        }
        public long Required {
            get { return bytes + files.Values.Sum() + 100 * 1024 * 1024; }
        }
        public long MiB {
            get { return (bytes + 1048575) / 1048576; }
        }
    }

    internal sealed class Installer {
        public static readonly Release Pin = Release.Read();
        const string Marker = ".panetide-cab";
        readonly CancellationToken cancel;
        readonly Action<Step, long> update;
        Step stage;
        internal Installer(CancellationToken token, Action<Step, long> progress) {
            cancel = token;
            update = progress;
        }
        public static string Select(string parent) {
            var p = new DirectoryInfo(parent);
            return p.Name.Equals("WebView2", StringComparison.OrdinalIgnoreCase)
                       ? p.FullName
                       : Path.Combine(p.FullName, "WebView2");
        }

        static void RequireLocal(string path) {
            if (path.Length < 3 || path[1] != ':' || path[2] != '\\' ||
                new DriveInfo(Path.GetPathRoot(path)).DriveType == DriveType.Network)
                throw new Problem("安装位置不可用", "请选择本机磁盘上的文件夹。", "WebView2 不支持网络位置。",
                                  true);
            for (var d = new DirectoryInfo(path); d != null; d = d.Parent)
                if (d.Exists && (d.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new Problem("安装位置不可用", "请选择其他文件夹。", "此路径包含链接或目录联接。", true);
        }
        // Never recurse through a junction or replace an unrelated directory.
        static bool KnownTree(DirectoryInfo dir, string prefix) {
            if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            foreach (var item in dir.EnumerateFileSystemInfos()) {
                if ((item.Attributes & FileAttributes.ReparsePoint) != 0) return false;
                string rel = prefix + item.Name;
                if (item is DirectoryInfo) {
                    if (!Pin.files.Keys.Any(k => k.StartsWith(rel + "/", StringComparison.Ordinal)) ||
                        !KnownTree((DirectoryInfo)item, rel + "/"))
                        return false;
                } else if (rel != Marker && !Pin.files.ContainsKey(rel)) return false;
            }
            return true;
        }
        internal static bool Replaceable(string dest) {
            if (File.Exists(dest)) return false;
            if (!Directory.Exists(dest)) return true;
            var dir = new DirectoryInfo(dest);
            if (!KnownTree(dir, "")) return false;
            if (!dir.EnumerateFileSystemInfos().Any()) return true;
            var mark = new FileInfo(Path.Combine(dest, Marker));
            return mark.Exists && mark.Length == 64 && File.ReadAllText(mark.FullName) == Pin.sha256;
        }
        internal static void Validate(string extracted) {
            if (!KnownTree(new DirectoryInfo(extracted), ""))
                throw new InvalidDataException("解压目录含有未登记的文件。");
            foreach (var pair in Pin.files) {
                var f = new FileInfo(Path.Combine(extracted, pair.Key.Replace('/', Path.DirectorySeparatorChar)));
                if (!f.Exists || f.Length != pair.Value)
                    throw new InvalidDataException("文件不完整 · " + pair.Key);
            }
        }
        static Problem Occupied() {
            return new Problem("安装位置不可用", "此文件夹已有其他文件，请更改位置。", "未覆盖任何现有文件。",
                               true);
        }
        void Stage(Step step) {
            cancel.ThrowIfCancellationRequested();
            stage = step;
            update(stage, 0);
        }
        internal void Transfer(Stream input, Stream output) {
            byte[] block = new byte[128 * 1024];
            long size = output.Position;
            var timer = Stopwatch.StartNew();
            while (true) {
                cancel.ThrowIfCancellationRequested();
                int count;
                try {
                    count = input.Read(block, 0, block.Length);
                } catch (IOException error) {
                    throw new WebException("接收中断", error, WebExceptionStatus.ReceiveFailure, null);
                }
                if (count == 0) break;
                size += count;
                if (size > Pin.bytes) throw new InvalidDataException("下载文件大小超出预期。");
                output.Write(block, 0, count);
                if (timer.ElapsedMilliseconds >= 90 || size == Pin.bytes) {
                    update(Step.Download, size);
                    timer.Restart();
                }
            }
            if (size != Pin.bytes) throw new EndOfStreamException("下载中断，收到 " + size + " 字节。");
        }
        internal static bool ValidRange(string header, long start) {
            return start > 0 && start < Pin.bytes &&
                   header == String.Format(CultureInfo.InvariantCulture, "bytes {0}-{1}/{2}", start,
                                           Pin.bytes - 1, Pin.bytes);
        }
        void Receive(Stream output) {
            var request = (HttpWebRequest)WebRequest.Create(Pin.url);
            if (output.Position > 0) request.AddRange(output.Position);
            request.Timeout = 30000;
            request.ReadWriteTimeout = 30000;
            request.AllowAutoRedirect = false;
            request.UserAgent = "PaneTide/Display";
            using (cancel.Register(request.Abort)) using (var response = (HttpWebResponse)request.GetResponse()) {
                if (response.StatusCode == HttpStatusCode.OK) {
                    // A proxy can ignore Range. Never append a full body to a partial file.
                    output.SetLength(0);
                    output.Position = 0;
                } else if (response.StatusCode != HttpStatusCode.PartialContent ||
                           !ValidRange(response.Headers["Content-Range"], output.Position)) {
                    throw new InvalidDataException("下载范围无效 · HTTP " + (int)response.StatusCode);
                }
                if (response.ContentLength >= 0 && response.ContentLength != Pin.bytes - output.Position)
                    throw new InvalidDataException("安装包大小不匹配。");
                using (var stream = response.GetResponseStream()) Transfer(stream, output);
            }
        }
        void Download(string file) {
            // The helper is a separate process. Use Windows' TLS defaults even
            // when an older .NET Framework compatibility profile is selected.
            ServicePointManager.SecurityProtocol = SecurityProtocolType.SystemDefault;
            using (var fileStream = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                for (int tries = 0; ; tries++) {
                    cancel.ThrowIfCancellationRequested();
                    try {
                        Receive(fileStream);
                        return;
                    } catch (WebException e) {
                        if (e.Response != null) e.Response.Close();
                        if (tries >= 2 || fileStream.Position == 0 ||
                            !(e.Status == WebExceptionStatus.ReceiveFailure || e.Status == WebExceptionStatus.Timeout ||
                              e.Status == WebExceptionStatus.ConnectionClosed || e.Status == WebExceptionStatus.KeepAliveFailure))
                            throw;
                    } catch (EndOfStreamException) {
                        if (tries >= 2 || fileStream.Position == 0) throw;
                    }
                    if (fileStream.Position == Pin.bytes) return;
                    cancel.WaitHandle.WaitOne(400 * (tries + 1));
                }
            }
        }
        internal void Verify(string cab) {
            var buf = new byte[262144];
            using (var f = File.OpenRead(cab)) using (var sha = SHA256.Create()) {
                int n;
                while ((n = f.Read(buf, 0, buf.Length)) > 0) {
                    cancel.ThrowIfCancellationRequested();
                    sha.TransformBlock(buf, 0, n, buf, 0);
                }
                sha.TransformFinalBlock(buf, 0, 0);
                if (f.Length != Pin.bytes || !String.Equals(BitConverter.ToString(sha.Hash).Replace("-", ""),
                                                            Pin.sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("SHA-256 校验失败。");
            }
        }
        void Run(string program, string args) {
            var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, program),
                                            args) { UseShellExecute = false, CreateNoWindow = true,
                                                    WorkingDirectory = Environment.SystemDirectory };
            using (var proc = Process.Start(info)) {
                var clock = Stopwatch.StartNew();
                while (!proc.WaitForExit(100)) {
                    if (cancel.IsCancellationRequested || clock.Elapsed.TotalMinutes > 4) {
                        try {
                            proc.Kill();
                        } catch (InvalidOperationException) {
                        }
                        proc.WaitForExit(5000);
                        cancel.ThrowIfCancellationRequested();
                        throw new TimeoutException(program + " 超时");
                    }
                }
                if (proc.ExitCode != 0) throw new IOException(program + " · 退出码 " + proc.ExitCode);
            }
        }
        internal static void Commit(string temp, string dest, string backup) {
            if (!Replaceable(dest)) throw Occupied();
            bool previous = Directory.Exists(dest);
            if (previous) Directory.Move(dest, backup);
            try {
                Directory.Move(temp, dest);
            } catch {
                if (previous) Directory.Move(backup, dest);
                throw;
            }
        }
        public void Install(string destination) {
            string target = Path.GetFullPath(destination);
            var parent = Directory.GetParent(target);
            if (parent == null ||
                !Path.GetFileName(target).Equals("WebView2", StringComparison.OrdinalIgnoreCase))
                throw Occupied();
            string ticket = Guid.NewGuid().ToString("N");
            string work = Path.Combine(parent.FullName, ".pt-" + ticket);
            string backup = Path.Combine(parent.FullName, ".pt-old-" + ticket);
            string cab = Path.Combine(work, "display.cab");
            string folder = Path.Combine(work, "Microsoft.WebView2.FixedVersionRuntime." + Pin.version + ".x64");
            bool created = false;
            try {
                RequireLocal(target);
                if (!Replaceable(target)) throw Occupied();
                long shortage = Pin.Required - new DriveInfo(parent.Root.FullName).AvailableFreeSpace;
                if (shortage > 0)
                    throw new Problem("磁盘空间不足",
                                      "还需约 " + ((shortage + 1048575) / 1048576) + " MB，请更改位置。",
                                      "可用空间不足以同时保存安装包和解压文件。", true);
                Directory.CreateDirectory(work);
                created = true;
                Stage(Step.Download);
                Download(cab);
                Stage(Step.Verify);
                Verify(cab);
                Stage(Step.Expand);
                Run("expand.exe", "\"" + cab + "\" -F:* \"" + work + "\"");
                Validate(folder);
                Stage(Step.Permissions);
                // Microsoft requires these read/execute grants for unpackaged
                // applications on Windows 10. They apply to the new engine only.
                Run("icacls.exe", "\"" + folder + "\" /grant *S-1-15-2-1:(OI)(CI)(RX) *S-1-15-2-2:(OI)(CI)(RX)");
                File.WriteAllText(Path.Combine(folder, Marker), Pin.sha256, new UTF8Encoding(false));
                Stage(Step.Commit);
                Commit(folder, target, backup);
                try {
                    if (Directory.Exists(backup) && Replaceable(backup)) Directory.Delete(backup, true);
                } catch (IOException) {
                } catch (UnauthorizedAccessException) {
                }
            } catch (Exception ex) {
                cancel.ThrowIfCancellationRequested();
                if (ex is Problem) throw;
                if (ex is InvalidDataException)
                    throw new Problem("组件校验失败", "安装包不完整，请重新下载。", ex.Message);
                if (ex is UnauthorizedAccessException || ex is PathTooLongException || stage == Step.Ready)
                    throw new Problem("安装位置不可用", "此位置无法写入，请选择其他文件夹。", ex.Message, true);
                if ((ex.HResult & 65535) == 112)
                    throw new Problem("磁盘空间不足", "请释放磁盘空间或更改位置。", ex.Message, true);
                if (ex is WebException || ex is EndOfStreamException)
                    throw new Problem("下载未完成", "请检查网络连接后重试。",
                                      ex is WebException ? ((WebException)ex).Status.ToString() : ex.Message);
                throw new Problem("安装未完成", "请检查安装位置或重试。", ex.Message);
            } finally {
                if (created && Directory.Exists(work)) {
                    try {
                        Directory.Delete(work, true);
                    } catch (IOException) {
                    } catch (UnauthorizedAccessException) {
                    }
                }
            }
        }
    }
}
