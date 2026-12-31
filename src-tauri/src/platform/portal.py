"""Wayland uses a user-selected single window. Never fall back to the monitor."""

import os
import uuid


class Portal:
    service = "org.freedesktop.portal.Desktop"
    path = "/org/freedesktop/portal/desktop"
    session = None
    owner = None
    pipeline = None
    fd = None
    has_sample = False
    crop = None

    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def supported(self):
        try:
            types = self.bus.call_sync(
                self.service,
                self.path,
                "org.freedesktop.DBus.Properties",
                "Get",
                GLib.Variant(
                    "(ss)",
                    ("org.freedesktop.portal.ScreenCast", "AvailableSourceTypes"),
                ),
                None,
                Gio.DBusCallFlags.NONE,
                1800,
                None,
            ).unpack()[0]
            return bool(types & 2)
        except GLib.Error:
            return False

    def call(self, iface, action, args, timeout=5000):
        return self.bus.call_sync(
            self.service,
            self.path,
            "org.freedesktop.portal." + iface,
            action,
            args,
            None,
            Gio.DBusCallFlags.NONE,
            timeout,
            None,
        ).unpack()

    def prompt(self, iface, action, signature, *params, **options):
        token = "pt" + uuid.uuid4().hex
        sender = self.bus.get_unique_name()[1:].replace(".", "_")
        path = "/org/freedesktop/portal/desktop/request/" + sender + "/" + token
        result = []

        def response(conn, sender, path, iface, signal_name, data):
            result.extend(data.unpack())
            loop.quit()

        loop = GLib.MainLoop()
        subscription = self.bus.signal_subscribe(
            self.service,
            "org.freedesktop.portal.Request",
            "Response",
            path,
            None,
            Gio.DBusSignalFlags.NONE,
            response,
        )
        timer = GLib.timeout_source_new(90000)
        timer.set_callback(lambda *_: loop.quit())
        timer.attach(None)
        try:
            config = {k: GLib.Variant(t, v) for k, (t, v) in options.items()}
            config["handle_token"] = GLib.Variant("s", token)
            reply = self.call(
                iface,
                action,
                GLib.Variant("(" + signature + "a{sv})", (*params, config)),
            )
            if not reply or reply[0] != path:
                raise ValueError("桌面门户未返回对应请求")
            if not result:
                loop.run()
            if not result or result[0] != 0:
                raise ValueError("未授权目标窗口，操作已取消")
            return result[1]
        finally:
            timer.destroy()
            self.bus.signal_unsubscribe(subscription)

    def close(self):
        if self.pipeline is not None:
            self.pipeline.set_state(self.gst.State.NULL)
            self.pipeline = None
        if self.fd is not None:
            with contextlib.suppress(OSError):
                os.close(self.fd)
            self.fd = None
        if self.session:
            with contextlib.suppress(GLib.Error):
                self.bus.call_sync(
                    self.service,
                    self.session,
                    "org.freedesktop.portal.Session",
                    "Close",
                    None,
                    None,
                    Gio.DBusCallFlags.NONE,
                    1000,
                    None,
                )
        self.session = self.owner = None
        self.has_sample = False
        self.crop = None

    def attach(self, key, control=False, passive=False):
        if self.session and key == self.owner and (not control or self.control):
            return
        if passive:
            raise ValueError("窗口尚未共享")
        self.close()
        # A capture alone must not also request keyboard or pointer control.
        iface = "RemoteDesktop" if control else "ScreenCast"
        try:
            session = self.prompt(
                iface,
                "CreateSession",
                "",
                session_handle_token=("s", "p" + uuid.uuid4().hex),
            )
            self.session = session["session_handle"]
            if control:
                self.prompt(iface, "SelectDevices", "o", self.session, types=("u", 3))
            self.prompt(
                "ScreenCast",
                "SelectSources",
                "o",
                self.session,
                types=("u", 2),
                multiple=("b", False),
            )
            result = self.prompt(iface, "Start", "os", self.session, "")
            streams = result.get("streams", [])
            if len(streams) != 1 or streams[0][1].get("source_type") != 2:
                raise ValueError("请选择单个目标窗口")
            self.stream, self.info = streams[0]
            if control and result.get("devices", 0) & 3 != 3:
                raise ValueError("请在系统提示中允许键盘和指针")
            self.owner, self.control = key, control
        except BaseException:
            self.close()
            raise

    def frame(self):
        if self.pipeline is None:
            gi.require_version("Gst", "1.0")
            gi.require_version("GstVideo", "1.0")
            from gi.repository import Gst, GstVideo

            self.video = GstVideo
            Gst.init(None)
            self.gst = Gst
            handles, files = self.bus.call_with_unix_fd_list_sync(
                self.service,
                self.path,
                "org.freedesktop.portal.ScreenCast",
                "OpenPipeWireRemote",
                GLib.Variant("(oa{sv})", (self.session, {})),
                None,
                Gio.DBusCallFlags.NONE,
                5000,
                None,
                None,
            )
            self.fd = files.get(handles.unpack()[0])
            self.pipeline = Gst.parse_launch(
                "pipewiresrc fd=%d path=%d always-copy=true ! videoconvert ! video/x-raw,format=RGB ! appsink name=shot sync=false drop=true max-buffers=1"
                % (self.fd, self.stream)
            )
            self.pipeline.set_state(Gst.State.PLAYING)
        sink = self.pipeline.get_by_name("shot")
        wait = self.gst.SECOND // 10 if self.has_sample else 3 * self.gst.SECOND
        sample = sink.emit("try-pull-sample", wait)
        # A compositor can skip unchanged frames. Reuse the sink's existing
        # sample only while this particular stream is still live.
        ended = self.pipeline.get_bus().pop_filtered(
            self.gst.MessageType.EOS | self.gst.MessageType.ERROR
        )
        if (
            not ended
            and not sample
            and self.has_sample
            and not sink.get_property("eos")
        ):
            sample = sink.get_property("last-sample")
        if ended or not sample:
            self.close()
            raise ValueError("目标窗口共享已结束或暂不可用")
        info = sample.get_caps().get_structure(0)
        w, h = info.get_value("width"), info.get_value("height")
        if w * h > 32_000_000:
            raise ValueError("请缩小窗口后重试")
        buf = sample.get_buffer()
        self.has_sample = True
        pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
            GLib.Bytes.new(buf.extract_dup(0, buf.get_size())),
            GdkPixbuf.Colorspace.RGB,
            False,
            8,
            w,
            h,
            (3 * w + 3) & ~3,
        )
        # Mutter gives window streams a fixed monitor-sized backing buffer.
        # The active window bounds travel with each buffer, including resizes.
        self.crop = None
        meta = buf.get_meta(self.video.video_crop_meta_api_get_type())
        if meta:
            # PyGObject exposes GstBuffer.get_meta as the base GstMeta.
            # Read its public VideoCropMeta suffix while the sample is alive.
            class Crop(ctypes.Structure):
                _fields_ = [
                    ("flags", ctypes.c_uint),
                    ("info", ctypes.c_void_p),
                    ("x", ctypes.c_uint),
                    ("y", ctypes.c_uint),
                    ("width", ctypes.c_uint),
                    ("height", ctypes.c_uint),
                ]

            if meta.info.size >= ctypes.sizeof(Crop):
                box = Crop.from_address(hash(meta))
                if 0 < box.width <= w - box.x and 0 < box.height <= h - box.y:
                    self.crop = (box.x, box.y, box.width, box.height)
                    pixbuf = pixbuf.new_subpixbuf(*self.crop)
        return pixbuf

    def notify(self, action, signature, *values):
        self.call(
            "RemoteDesktop",
            "Notify" + action,
            GLib.Variant("(oa{sv}" + signature + ")", (self.session, {}, *values)),
        )
