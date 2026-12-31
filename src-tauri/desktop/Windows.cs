// Per-user, on-demand UI Automation adapter for Windows 10/11.
// Runtime IDs have no authority of their own. Each request revalidates the
// executable, process, top-level window and fresh accessible element.
using System;
using System.Text;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Web.Script.Serialization;
using Json = System.Collections.Generic.Dictionary<string,object>;

internal static class Desktop {
    delegate bool Visitor(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor cb, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd,StringBuilder text,int count);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Bounds rect);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x,uint y,uint data,UIntPtr info);
    [DllImport("user32.dll")] static extern void keybd_event(byte code,byte scan,uint flags,UIntPtr info);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd,int cmd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd,IntPtr after,int x,int y,int w,int h,uint flags);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd,IntPtr hdc,uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [StructLayout(LayoutKind.Sequential)]
    struct Bounds {
        public int left,top,right,bottom;
        public int width {get{return right-left;}}
        public int height {get{return bottom-top;}}
        public int[] Frame(){return new int[]{left,top,width,height};}
    }
    static readonly JavaScriptSerializer codec=new JavaScriptSerializer { MaxJsonLength=8*1024*1024 };
    static readonly Dictionary<string,string> known=new Dictionary<string,string>();
    static volatile bool paused;
    class Notice:Exception{public Notice(string message):base(message){}}
    class Window {
        public IntPtr hwnd;
        public int pid;
        public string app,path,title,key;
        public Bounds rect;
    }
    static string field(Json obj,string key){
        object v;return obj!=null && obj.TryGetValue(key,out v) && v!=null ? v.ToString() : "";
    }
    static bool flag(Json obj,string key){return field(obj,key)=="True";}
    static int number(Json obj,string key){return int.Parse(field(obj,key));}
    static string clean(string value){
        if(value==null)return "";
        return new string(value.Take(320).Select(c=>Char.IsControl(c)?' ':c).ToArray()).Trim();
    }
    static string alias(string path){
        var fn=Path.GetFileName(path).ToLowerInvariant();
        using(var sha=SHA256.Create()){
            var hash=BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToLowerInvariant())),0,8).Replace("-","");
            return "win."+new string(fn.Where(c=>c<128&&(Char.IsLetterOrDigit(c)||"._-".Contains(c))).ToArray())+"."+hash;
        }
    }
    static string identify(string path){
        var id=alias(path);known[id]=path;return id;
    }
    static bool browser(string id,string path){
        var exe=Path.GetFileName(path).ToLowerInvariant();
        return (id=="edge"&&exe=="msedge.exe")||(id=="chrome"&&exe=="chrome.exe");
    }
    static string text(IntPtr h){
        var s=new StringBuilder(512);GetWindowText(h,s,s.Capacity);return clean(s.ToString());
    }
    static List<Window> windows(string app){
        var list=new List<Window>();
        EnumWindows((h,p)=>{
            try{
                int pid;Bounds r;
                if(!IsWindowVisible(h)||GetWindowThreadProcessId(h,out pid)==0||!GetWindowRect(h,out r))return true;
                var title=text(h);
                if(title.Length==0||r.width<45||r.height<20||title=="Program Manager")return true;
                using(var proc=Process.GetProcessById(pid)){
                    if(proc.SessionId!=Process.GetCurrentProcess().SessionId)return true;
                    string path=proc.MainModule.FileName;
                    if(!File.Exists(path))return true;
                    string id=identify(path);
                    if(app.Length!=0&&id!=app&&!browser(app,path))return true;
                    list.Add(new Window{hwnd=h,app=id,path=path,pid=pid,rect=r,title=title,key=pid+"."+h.ToInt64()});
                }
            }catch(Exception){/* protected system process */}
            return list.Count<256;
        },IntPtr.Zero);
        return list;
    }
    static void installed(){
        foreach(var exe in new[]{"notepad.exe","mspaint.exe","calc.exe","write.exe"}){
            string file=Path.Combine(Environment.SystemDirectory,exe);
            if(File.Exists(file))identify(file);
        }
        foreach(var dir in new[]{Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)+@"\Programs"}){
            foreach(var name in new[]{@"Microsoft VS Code\Code.exe",@"Cursor\Cursor.exe",@"Zed\Zed.exe",@"LibreOffice\program\soffice.exe"}){
                var file=Path.Combine(dir,name);if(File.Exists(file))identify(file);
            }
        }
    }
    static object status(bool apps){
        var items=new List<object>();
        if(apps){
            known.Clear();
            var live=new HashSet<string>(windows("").Select(w=>w.app));
            installed();
            foreach(var entry in known){
                string name=Path.GetFileNameWithoutExtension(entry.Value);
                try{var title=FileVersionInfo.GetVersionInfo(entry.Value).FileDescription;
                    if(!String.IsNullOrWhiteSpace(title))name=title;}catch(Exception){}
                items.Add(new{id=entry.Key,name=clean(name),running=live.Contains(entry.Key)});
            }
        }
        return new{accessibility=Environment.UserInteractive,screen=Environment.UserInteractive,
            canCapture=true,paused=paused,applications=items};
    }
    static void fresh(Window w,bool focus=false){
        int pid;
        if(paused)throw new Notice("电脑控制已暂停");
        if(!IsWindow(w.hwnd)||GetWindowThreadProcessId(w.hwnd,out pid)==0||pid!=w.pid||text(w.hwnd)!=w.title)
            throw new Notice("窗口已变化，请重新读取");
        if(focus&&GetForegroundWindow()!=w.hwnd)throw new Notice("请先将目标窗口切到前台");
    }
    static void foreground(Window w){
        fresh(w);
        if(IsIconic(w.hwnd))ShowWindowAsync(w.hwnd,9);
        if(GetForegroundWindow()!=w.hwnd)SetForegroundWindow(w.hwnd);
        for(int i=0;i<12&&GetForegroundWindow()!=w.hwnd;++i)Thread.Sleep(30);
        fresh(w,true);
    }
    static string nodeKey(AutomationElement a){return string.Join(".",a.GetRuntimeId());}
    static List<AutomationElement> elements(Window w,out bool partial){
        var result=new List<AutomationElement>();
        var queue=new Queue<AutomationElement>();
        var root=AutomationElement.FromHandle(w.hwnd);
        queue.Enqueue(root);
        var walker=TreeWalker.ControlViewWalker;
        var clock=Stopwatch.StartNew();
        while(queue.Count!=0 && result.Count<220 && clock.ElapsedMilliseconds<2200){
            AutomationElement parent=queue.Dequeue();
            try{
                for(var a=walker.GetFirstChild(parent);a!=null;a=walker.GetNextSibling(a)){
                    if(result.Count>=220||clock.ElapsedMilliseconds>2200)break;
                    if(a.Current.ProcessId!=w.pid||a.Current.IsPassword||a.Current.IsOffscreen)continue;
                    if(a.Current.ClassName.IndexOf("Chrome_RenderWidgetHost",StringComparison.OrdinalIgnoreCase)>=0)continue;
                    result.Add(a);queue.Enqueue(a);
                }
            }catch(ElementNotAvailableException){}
        }
        partial=queue.Count!=0||result.Count==220;
        return result;
    }
    static string role(AutomationElement e){
        string s=e.Current.ControlType.ProgrammaticName.Replace("ControlType.","");
        return s=="Text"?"StaticText":s;
    }
    static string label(AutomationElement e){
        string value=clean(e.Current.Name);
        if(value=="" && (role(e)=="Edit"||role(e)=="Document")){
            object pattern;
            if(e.TryGetCurrentPattern(ValuePattern.Pattern,out pattern))value=clean(((ValuePattern)pattern).Current.Value);
        }
        return value;
    }
    static object accessible(Window w,string op,Json args,Json request){
        bool partial;
        var all=elements(w,out partial);
        if(op=="desktop_read"||op=="desktop_find"||op=="desktop_wait"){
            var rows=new List<object>();
            string needle=op=="desktop_read"?"":field(args,"text");
            foreach(var node in all){
                try{
                    var name=label(node);var type=role(node);
                    if((name.Length==0&&type=="StaticText")||name.IndexOf(needle,StringComparison.OrdinalIgnoreCase)<0)continue;
                    rows.Add(new{role=type,name=name,key=nodeKey(node)});
                }catch(ElementNotAvailableException){}
            }
            return new{frame=w.rect.Frame(),rows=rows,partial=partial};
        }
        if(op=="desktop_menu"||op=="desktop_menu_press"){
            var names=all.Where(a=>role(a)=="MenuItem").ToList();
            var title=field(args,"title");
            if(title.Length>0){
                var matches=names.Where(a=>label(a)==title).ToList();
                if(matches.Count!=1)throw new Notice("未找到唯一的菜单");
                object expand;
                if(op=="desktop_menu_press"){
                    fresh(w,true);
                    if(matches[0].TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out expand)){
                        ((ExpandCollapsePattern)expand).Expand();Thread.Sleep(180);
                    }
                }
                names=matches[0].FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.MenuItem))
                    .Cast<AutomationElement>().Where(a=>a.Current.ProcessId==w.pid&&!a.Current.IsPassword).ToList();
            }
            if(op=="desktop_menu")return new{text=string.Join("\n",names.Select(label).Take(100))};
            var item=names.Where(n=>label(n)==field(args,"item")&&n.Current.IsEnabled).ToList();
            if(item.Count!=1)throw new Notice("菜单项已变化");
            fresh(w,true);
            ((InvokePattern)item[0].GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            return new{text="已选择菜单项"};
        }
        var target=(Json)request["node"];
        var element=all.FirstOrDefault(a=>nodeKey(a)==field(target,"key"));
        if(element==null || !element.Current.IsEnabled || role(element)!=field(target,"role") || label(element)!=field(target,"name"))
            throw new Notice("控件已变化，请重新读取");
        fresh(w);
        object pattern;
        if(op=="desktop_fill"&&element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)){
            var edit=(ValuePattern)pattern;
            if(edit.Current.IsReadOnly)throw new Notice("控件只读");
            edit.SetValue(field(args,"text"));
        }else if(op=="desktop_scroll"&&element.TryGetCurrentPattern(ScrollPattern.Pattern,out pattern)){
            ((ScrollPattern)pattern).Scroll(ScrollAmount.NoAmount,field(args,"direction")=="up"?ScrollAmount.LargeDecrement:ScrollAmount.LargeIncrement);
        }else if(op=="desktop_press"&&element.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)){
            ((InvokePattern)pattern).Invoke();
        }else if(op=="desktop_press"&&element.TryGetCurrentPattern(TogglePattern.Pattern,out pattern)){
            ((TogglePattern)pattern).Toggle();
        }else if(op=="desktop_press"&&element.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern)){
            ((SelectionItemPattern)pattern).Select();
        }else throw new Notice("此控件不支持该操作");
        return new{text="已完成"};
    }

    static object capture(Window w,Json args){
        fresh(w);
        int width=w.rect.width,height=w.rect.height;
        if(IsIconic(w.hwnd)||width<1||height<1||width>12288||height>12288||(long)width*height>32000000)
            throw new Notice("请恢复或缩小目标窗口");
        Rectangle area=new Rectangle(0,0,width,height);
        if(field(args,"region").Length>0){
            var v=field(args,"region").Split(',').Select(int.Parse).ToArray();
            var requested=new Rectangle(v[0],v[1],v[2],v[3]);
            if(!area.Contains(requested)||requested.Width<=0||requested.Height<=0)throw new Notice("截图区域超出窗口");
            area=requested;
        }
        using(var image=new Bitmap(width,height,PixelFormat.Format24bppRgb)){
            using(var graphics=Graphics.FromImage(image)){
                IntPtr dc=graphics.GetHdc();
                try{if(!PrintWindow(w.hwnd,dc,2))throw new Notice("当前窗口未提供截图");}
                finally{graphics.ReleaseHdc(dc);}
            }
            fresh(w);
            Bounds latest;
            if(!GetWindowRect(w.hwnd,out latest)||!latest.Equals(w.rect))throw new Notice("窗口已移动，请重新截图");
            var scale=Math.Min(1,1440.0/Math.Max(area.Width,area.Height));
            using(var small=new Bitmap(Math.Max(1,(int)(area.Width*scale)),Math.Max(1,(int)(area.Height*scale))))
            using(var output=new MemoryStream()){
                using(var g=Graphics.FromImage(small)){
                    g.InterpolationMode=System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                    g.DrawImage(image,new Rectangle(0,0,small.Width,small.Height),area,GraphicsUnit.Pixel);
                }
                small.Save(output,ImageFormat.Jpeg);
                object input;object[] point;double[] pointer=null;
                if(args.TryGetValue("pointer",out input)&&(point=input as object[])!=null&&point.Length==2)
                    pointer=new[]{Convert.ToDouble(point[0])/width,Convert.ToDouble(point[1])/height};
                return new{text=area.Width+" × "+area.Height,image=Convert.ToBase64String(output.ToArray()),pointer=pointer};
            }
        }
    }
    static void mouse(Window w,int x,int y){
        fresh(w,true);
        var pt=new Point(w.rect.left+x,w.rect.top+y);
        if(x<0||x>=w.rect.width||y<0||y>=w.rect.height||GetAncestor(WindowFromPoint(pt),2)!=w.hwnd)
            throw new Notice("目标位置超出窗口或已被遮挡");
        if(!SetCursorPos(pt.X,pt.Y))throw new Notice("目标窗口暂不可用");
    }
    static void keys(Window w,string value){
        var map=new Dictionary<string,byte>{
            {"up",38},{"down",40},{"left",37},{"right",39},{"tab",9},{"esc",27},{"return",13},
            {"pageup",33},{"pagedown",34},{"home",36},{"end",35},{"space",32},
            {"f",70},{"s",83},{"a",65},{"z",90},{"cmd",17},{"shift",16}
        };
        var pressed=new Stack<byte>();
        try{
            foreach(var s in value.Split('+')){
                fresh(w,true);
                var k=map[s];keybd_event(k,0,0,UIntPtr.Zero);pressed.Push(k);
            }
        }finally{while(pressed.Count!=0)keybd_event(pressed.Pop(),0,2,UIntPtr.Zero);}
    }
    static object run(Json request){
        string op=field(request,"op"),id=field(request,"app");
        var args=request.ContainsKey("args")?(Json)request["args"]:new Json();
        if(op=="resume"){paused=false;return new{};}
        if(op=="status")return status(flag(request,"apps"));
        if(paused)throw new Notice("电脑控制已暂停");
        if(op=="available"||op=="accessibility"||op=="screen")return new{};
        var candidates=windows(id);
        if(op=="badge"){
            var item=candidates.FirstOrDefault();
            if(item==null)throw new Notice("请先打开应用");
            if(flag(request,"activate")){foreground(item);return new{};}
            using(var icon=Icon.ExtractAssociatedIcon(item.path))
            using(var bmp=icon.ToBitmap())
            using(var bytes=new MemoryStream()){
                bmp.Save(bytes,ImageFormat.Png);
                return new{name=Path.GetFileNameWithoutExtension(item.path), icon=Convert.ToBase64String(bytes.ToArray())};
            }
        }
        if(op=="desktop_open"){
            installed();
            string path;
            if(!known.TryGetValue(id,out path)||!File.Exists(path)||alias(path)!=id)throw new Notice("应用已变化，请重新授权");
            Process.Start(new ProcessStartInfo(path){UseShellExecute=false,WorkingDirectory=Path.GetDirectoryName(path)});
            return new{};
        }
        if(op=="desktop_windows"){
            string title=field(args,"title");
            return new{windows=candidates.Where(x=>!IsIconic(x.hwnd)&&x.title.IndexOf(title,StringComparison.OrdinalIgnoreCase)>=0)
                       .Select(x=>new{window=x.key,title=x.title,frame=x.rect.Frame()}).ToArray()};
        }
        var chosen=candidates.FirstOrDefault(x=>x.key==field(args,"window")&&x.title==field(request,"title"));
        if(chosen==null)throw new Notice("窗口已变化，请重新查询窗口");
        fresh(chosen);
        switch(op){
            case "desktop_capture":return capture(chosen,args);
            case "desktop_minimize":
            case "desktop_restore":
                bool hide=op=="desktop_minimize";
                ShowWindowAsync(chosen.hwnd,hide?6:9);
                for(int i=0;i<16&&IsIconic(chosen.hwnd)!=hide;i++)Thread.Sleep(40);
                if(IsIconic(chosen.hwnd)!=hide)throw new Notice("窗口状态未改变");
                break;
            case "desktop_resize":
                if(!SetWindowPos(chosen.hwnd,IntPtr.Zero,number(args,"x"),number(args,"y"),number(args,"width"),number(args,"height"),0x14))throw new Notice("无法调整窗口");
                break;
            case "desktop_focus":foreground(chosen);break;
            case "desktop_key":keys(chosen,field(args,"key"));break;
            case "desktop_click":case "desktop_double_click":case "desktop_right_click":case "desktop_hover":case "desktop_drag":
                int x=number(args,"x"),y=number(args,"y");
                mouse(chosen,x,y);
                if(op=="desktop_hover")break;
                for(int i=0;i<(op=="desktop_double_click"?2:1);i++){
                    bool right=op=="desktop_right_click";
                    mouse(chosen,x,y);
                    mouse_event(right?8u:2u,0,0,0,UIntPtr.Zero);
                    try{
                        if(op=="desktop_drag"){
                            int dx=number(args,"toX")-x,dy=number(args,"toY")-y;
                            for(int j=1;j<=16;j++){
                                mouse(chosen,x+dx*j/16,y+dy*j/16);Thread.Sleep(12);
                            }
                        }
                    }finally{mouse_event(right?16u:4u,0,0,0,UIntPtr.Zero);}
                    if(op=="desktop_double_click")Thread.Sleep(40);
                }
                break;
            default:return accessible(chosen,op,args,request);
        }
        return new{text="已完成"};
    }
    [MTAThread]
    static void Main(){
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Console.InputEncoding=new UTF8Encoding(false);
        Console.OutputEncoding=new UTF8Encoding(false);
        Console.CancelKeyPress+=(s,e)=>{e.Cancel=true;paused=true;};
        while(true){
            var input=Task.Factory.StartNew(()=>Console.ReadLine());
            if(!input.Wait(TimeSpan.FromMinutes(1))||input.Result==null)return;
            object reply;
            using(var stop=new Timer(_=>{
                if(GetAsyncKeyState(0x11)<0&&GetAsyncKeyState(0x12)<0&&GetAsyncKeyState(0x1b)<0)paused=true;
            },null,0,35)){
                try{reply=run(codec.Deserialize<Json>(input.Result));}
                catch(Notice n){reply=new{error=n.Message,paused=paused};}
                catch(Exception){reply=new{error="系统无法完成操作，请确认应用权限并重新读取窗口",paused=paused};}
            }
            Console.WriteLine(codec.Serialize(reply));Console.Out.Flush();
        }
    }
}
