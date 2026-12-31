// A transient native popup. No additional webview or message loop.
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <windowsx.h>

#include "tray_colors.h"

extern void panetide_tray_exit(void);
static HWND popup;
static int dpi, theme;
static BOOL hot;
static ULONGLONG opened;
static int px(int n) { return MulDiv(n,dpi,96); }
static BOOL inside(HWND w, LPARAM xy) {
    RECT r;
    GetClientRect(w,&r);
    InflateRect(&r,-px(5),-px(5));
    POINT p = {GET_X_LPARAM(xy),GET_Y_LPARAM(xy)};
    return PtInRect(&r,p);
}
static void paint(HWND w) {
    PAINTSTRUCT ps;
    HDC dc = BeginPaint(w,&ps);
    RECT r;
    GetClientRect(w,&r);
    COLORREF bg = colors[theme][0], fg = colors[theme][1];
    HBRUSH b = CreateSolidBrush(bg);
    FillRect(dc,&r,b);
    DeleteObject(b);
    InflateRect(&r,-px(5),-px(5));
    if(hot) {
        b = CreateSolidBrush(((bg & 0xfefefe)>>1) + ((colors[theme][2] & 0xfefefe)>>1));
        HGDIOBJ old = SelectObject(dc,b);
        HGDIOBJ pen = SelectObject(dc,GetStockObject(NULL_PEN));
        RoundRect(dc,r.left,r.top,r.right,r.bottom,px(16),px(16));
        SelectObject(dc,old);
        SelectObject(dc,pen);
        DeleteObject(b);
    }
    SetTextColor(dc,fg);
    SetBkMode(dc,TRANSPARENT);
    HFONT font = CreateFontW(-px(14),0,0,0,FW_NORMAL,0,0,0,DEFAULT_CHARSET,
        0,0,CLEARTYPE_QUALITY,0,L"Segoe UI");
    HGDIOBJ prev = SelectObject(dc,font);
    r.left = px(42);
    DrawTextW(dc,L"\x9000\x51fa PaneTide",-1,&r,DT_SINGLELINE|DT_VCENTER);
    SelectObject(dc,prev);
    DeleteObject(font);
    HPEN pen = CreatePen(PS_SOLID,px(2),fg);
    prev = SelectObject(dc,pen);
    Arc(dc,px(17),px(17),px(30),px(30),px(20),px(17),px(26),px(17));
    MoveToEx(dc,px(23),px(15),NULL);
    LineTo(dc,px(23),px(23));
    SelectObject(dc,prev);
    DeleteObject(pen);
    EndPaint(w,&ps);
}
static LRESULT CALLBACK menu_proc(HWND w,UINT msg,WPARAM key,LPARAM param) {
    switch(msg) {
    case WM_ACTIVATE:
        if(LOWORD(key)==WA_INACTIVE) PostMessageW(w,WM_CLOSE,0,0);
        return 0;
    case WM_KEYDOWN:
        if(key==VK_ESCAPE) DestroyWindow(w);
        else if(key==VK_RETURN || key==VK_SPACE) { DestroyWindow(w); panetide_tray_exit(); }
        else { hot=TRUE; InvalidateRect(w,NULL,FALSE); }
        return 0;
    case WM_MOUSEMOVE: {
        BOOL over = inside(w,param);
        if(hot!=over) {
            hot=over;
            TRACKMOUSEEVENT track={sizeof(track),TME_LEAVE,w,0};
            TrackMouseEvent(&track);
            InvalidateRect(w,NULL,FALSE);
        }
        return 0;
    }
    case WM_MOUSELEAVE: hot=FALSE; InvalidateRect(w,NULL,FALSE); return 0;
    case WM_LBUTTONDOWN: if(inside(w,param)) SetCapture(w); return 0;
    case WM_LBUTTONUP:
        if(GetCapture()==w) {
            ReleaseCapture();
            BOOL run=inside(w,param);
            DestroyWindow(w);
            if(run) panetide_tray_exit();
        }
        return 0;
    case WM_PAINT: paint(w); return 0;
    case WM_TIMER: {
        ULONGLONG ms = GetTickCount64()-opened;
        if(ms>=100) KillTimer(w,1);
        SetLayeredWindowAttributes(w,0,(BYTE)(ms>=100?255:155+ms),LWA_ALPHA);
        return 0;
    }
    case WM_DESTROY: popup=NULL; return 0;
    }
    return DefWindowProcW(w,msg,key,param);
}
void panetide_menu(int index) {
    if(popup) DestroyWindow(popup);
    HINSTANCE app=GetModuleHandleW(NULL);
    WNDCLASSW wc={0};
    wc.style=CS_DROPSHADOW;
    wc.lpfnWndProc=menu_proc;
    wc.hInstance=app;
    wc.hCursor=LoadCursorW(NULL,MAKEINTRESOURCEW(32512));
    wc.lpszClassName=L"PaneTideTrayPopup";
    RegisterClassW(&wc);
    POINT p;
    GetCursorPos(&p);
    MONITORINFO mi={0};
    mi.cbSize=sizeof(mi);
    GetMonitorInfoW(MonitorFromPoint(p,MONITOR_DEFAULTTONEAREST),&mi);
    RECT r=mi.rcWork;
    theme=index>=0 && index<5 ? index : 3;
    hot=FALSE;
    HWND w=CreateWindowExW(WS_EX_TOOLWINDOW|WS_EX_TOPMOST|WS_EX_LAYERED,
        wc.lpszClassName,L"PaneTide",WS_POPUP,p.x,p.y,1,1,NULL,NULL,app,NULL);
    if(!w) return;
    popup=w;
    dpi=GetDpiForWindow(w);
    int width=px(164), height=px(46), gap=px(6);
    int x=max(r.left+gap,min(p.x-width/2,r.right-width-gap));
    int y=p.y-height-gap;
    if(y<r.top+gap) y=max(p.y+gap,r.top+gap);
    y=min(y,r.bottom-height-gap);
    SetWindowPos(w,HWND_TOPMOST,x,y,width,height,SWP_NOACTIVATE);
    SetWindowRgn(w,CreateRoundRectRgn(0,0,width+1,height+1,px(24),px(24)),FALSE);
    BOOL motion=FALSE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION,0,&motion,0);
    opened=GetTickCount64();
    SetLayeredWindowAttributes(w,0,motion && SetTimer(w,1,16,NULL)?155:255,LWA_ALPHA);
    ShowWindow(w,SW_SHOW);
    SetForegroundWindow(w);
    SetFocus(w);
}
