/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

// The dictionary window lists the definitions of the current document, each
// term and its definition cropped from the pages:
//
//   Page 4
//   term
//     definition, as wide as the window
//   ----------------------------------

#include "base/Base.h"
#include "base/File.h"
#include "base/GuessFileType.h"
#include "base/Pixmap.h"
#include "base/UITask.h"
#include "base/Win.h"
#include "gui/Dpi.h"
#include "gui/UIModels.h"
#include "gui/PlatformFont.h"
#include "gui/Gfx.h"
#include "gui/GuiColors.h"
#include "gui/PlatformWindow.h"
#include "gui/Layout.h"
#include "gui/win/WinGui.h"
#include "gui/VirtCtrl.h"
#include "Settings.h"
#include "DisplayMode.h"
#include "AppSettings.h"
#include "DocController.h"
#include "EngineBase.h"
#include "EngineAll.h"
#include "DisplayModel.h"
#include "MainWindow.h"
#include "AIChatTypes.h"
#include "WindowTab.h"
#include "SumatraPDF.h"
#include "Translations.h"
#include "SumatraConfig.h"
#include "GlossaryWindow.h"

constexpr const WCHAR* kGlossaryClass = L"SumatraPDFGlossary";
constexpr int kGlossaryTimerId = 1;
// how often the window looks for another document or changed definitions
constexpr int kGlossaryPollMs = 300;
constexpr int kGlossaryWindowDx = 520;
constexpr int kGlossaryWindowDy = 640;
constexpr int kGlossaryPad = 12;
constexpr int kGlossaryGap = 6;
constexpr int kGlossaryIndent = 16;
constexpr int kGlossaryLineDy = 40;
// space around the glyphs of a term, in points
constexpr float kTermMargin = 2.f;
// a term is a headword: shown larger than its definition
constexpr float kTermScale = 1.4f;
constexpr float kMinCropZoom = 0.2f;
constexpr float kMaxCropZoom = 4.f;

constexpr Color kGlossaryBg = kColWhite;
constexpr Color kGlossaryLabel = MkGray(0x66);
constexpr Color kGlossaryLine = MkGray(0xd0);

// a part of a page shown in the window
struct PageCrop {
    int pageNo = 0;
    RectF area;
    // where it goes in the list, before scrolling, and at what zoom
    Rect dst;
    float zoom = 0;
    Pixmap* bmp = nullptr;
    // the zoom bmp was rendered at; 0 before the first render
    float bmpZoom = 0;
};

struct GlossaryRow {
    PageCrop term;
    PageCrop def;
    Rect label;
};

struct GlossaryWnd : WindowBase {
    MainWindow* win = nullptr;
    // the document listed, AddRef'd
    EngineBase* engine = nullptr;
    int gen = 0;
    Vec<GlossaryRow> rows;
    // tells renders of an earlier list apart
    int listId = 0;
    bool rendering = false;
    // the size the rows were laid out for
    Size laidOut;
    int contentDy = 0;
    int scrollY = 0;

    ~GlossaryWnd() override;
    void OnClose(WindowBase::CloseEvent*);
    void OnDestroy(WindowBase::DestroyEvent*);
};

static GlossaryWnd* gGlossaryWnd = nullptr;
static int gLastListId = 0;

static void DeleteRows(GlossaryWnd* w) {
    for (GlossaryRow& row : w->rows) {
        FreePixmap(row.term.bmp);
        FreePixmap(row.def.bmp);
    }
    VecReset(w->rows);
}

GlossaryWnd::~GlossaryWnd() {
    DeleteRows(this);
    if (engine) {
        engine->Release();
    }
}

//--- layout

static float CropZoom(RectF area, float zoom, int maxDx) {
    if (area.dx > 0 && area.dx * zoom > (float)maxDx) {
        zoom = (float)maxDx / area.dx;
    }
    return std::max(zoom, kMinCropZoom);
}

static void PlaceCrop(PageCrop& crop, float zoom, int x, int y) {
    crop.zoom = zoom;
    crop.dst = {x, y, (int)(crop.area.dx * zoom), (int)(crop.area.dy * zoom)};
}

// The widest definition fills the window; the others keep the same text size
static void LayoutRows(GlossaryWnd* w, Size size) {
    int pad = DpiScale(kGlossaryPad);
    int gap = DpiScale(kGlossaryGap);
    int indent = DpiScale(kGlossaryIndent);
    int fullDx = std::max(size.dx - (2 * pad), 1);
    int defDx = std::max(fullDx - indent, 1);

    float widest = 0;
    for (GlossaryRow& row : w->rows) {
        widest = std::max(widest, row.def.area.dx);
    }
    float zoom = widest > 0 ? std::min((float)defDx / widest, kMaxCropZoom) : 1.f;

    int labelDy = GfxMeasureText(GetDefaultGuiFont(), StrL("Ag")).dy;
    int y = pad;
    for (GlossaryRow& row : w->rows) {
        row.label = {pad, y, fullDx, labelDy};
        y += labelDy + gap;
        PlaceCrop(row.term, CropZoom(row.term.area, zoom * kTermScale, fullDx), pad, y);
        y += row.term.dst.dy + gap;
        PlaceCrop(row.def, CropZoom(row.def.area, zoom, defDx), pad + indent, y);
        y += row.def.dst.dy + (2 * pad);
    }
    w->contentDy = y;
    w->laidOut = size;
}

// the scrollbar always shows, so that the width the rows fit doesn't change
static void ScrollGlossary(GlossaryWnd* w, int y) {
    int pageDy = w->laidOut.dy;
    w->scrollY = limitValue(y, 0, std::max(w->contentDy - pageDy, 0));
    SCROLLINFO si{};
    si.cbSize = sizeof(si);
    si.fMask = SIF_ALL | SIF_DISABLENOSCROLL;
    si.nMax = std::max(w->contentDy - 1, 0);
    si.nPage = (UINT)std::max(pageDy, 0);
    si.nPos = w->scrollY;
    SetScrollInfo(w->hwnd, SB_VERT, &si, TRUE);
    HwndInvalidate(w->hwnd);
}

//--- rendering, one crop at a time on a background thread

struct CropRender {
    int listId = 0;
    int row = 0;
    bool isTerm = false;
    // AddRef'd while rendering
    EngineBase* engine = nullptr;
    int pageNo = 0;
    RectF area;
    float zoom = 0;
    Pixmap* bmp = nullptr;
};

static void CropRenderDone(CropRender* job) {
    GlossaryWnd* w = gGlossaryWnd;
    if (w) {
        w->rendering = false;
    }
    if (w && w->listId == job->listId && job->row < len(w->rows)) {
        GlossaryRow& row = w->rows[job->row];
        PageCrop& crop = job->isTerm ? row.term : row.def;
        FreePixmap(crop.bmp);
        crop.bmp = job->bmp;
        crop.bmpZoom = job->zoom;
        job->bmp = nullptr;
    }
    if (w) {
        HwndInvalidate(w->hwnd);
    }
    FreePixmap(job->bmp);
    delete job;
}

static void CropRenderThread(CropRender* job) {
    RenderPageArgs args(job->pageNo, job->zoom, 0, &job->area);
    job->bmp = job->engine->RenderPage(args);
    job->engine->Release();
    auto fn = MkFunc0<CropRender>(CropRenderDone, job);
    uitask::Post(fn, "GlossaryRenderDone");
}

static void RenderCrop(GlossaryWnd* w, int row, bool isTerm) {
    const PageCrop& crop = isTerm ? w->rows[row].term : w->rows[row].def;
    auto* job = new CropRender();
    job->listId = w->listId;
    job->row = row;
    job->isTerm = isTerm;
    job->engine = w->engine;
    job->engine->AddRef();
    job->pageNo = crop.pageNo;
    job->area = crop.area;
    job->zoom = crop.zoom;
    w->rendering = true;
    auto fn = MkFunc0<CropRender>(CropRenderThread, job);
    RunAsync(fn, StrL("GlossaryRender"));
}

//--- painting

// Draws a crop if it's on screen; until it's rendered at the current zoom the
// earlier bitmap is stretched
static void PaintCrop(GlossaryWnd* w, Gfx* gfx, Rect view, int row, bool isTerm) {
    PageCrop& crop = isTerm ? w->rows[row].term : w->rows[row].def;
    Rect r = crop.dst;
    r.y += view.y - w->scrollY;
    if (r.Intersect(view).IsEmpty()) {
        return;
    }
    if (crop.bmp) {
        gfx->DrawPixmap(crop.bmp, r);
    }
    if (crop.bmpZoom != crop.zoom && !w->rendering) {
        RenderCrop(w, row, isTerm);
    }
}

static void PaintGlossary(VirtPaintCtx* ctx) {
    GlossaryWnd* w = gGlossaryWnd;
    if (!w) {
        return;
    }
    Gfx* gfx = ctx->gfx;
    Rect view = ctx->bounds;
    gfx->FillRect(view, kGlossaryBg);
    if (view.Size() != w->laidOut) {
        LayoutRows(w, view.Size());
        ScrollGlossary(w, w->scrollY);
    }

    PlatformFont* font = GetDefaultGuiFont();
    int pad = DpiScale(kGlossaryPad);
    if (len(w->rows) == 0) {
        Rect r = view;
        r.Inflate(-pad, -pad);
        Str msg = Tr("No definitions yet. Use Add Definition to create one.");
        gfx->DrawText(msg, r, gfxTextCenter | gfxTextWrap, font, kGlossaryLabel);
        return;
    }
    for (int i = 0; i < len(w->rows); i++) {
        const GlossaryRow& row = w->rows[i];
        Rect label = row.label;
        label.y += view.y - w->scrollY;
        TempStr page = w->engine->GetPageLabeTemp(row.def.pageNo);
        gfx->DrawText(fmt(Tr("Page %s").s, page), label, gfxTextSingleLine, font, kGlossaryLabel);
        PaintCrop(w, gfx, view, i, true);
        PaintCrop(w, gfx, view, i, false);
        int lineY = row.def.dst.Bottom() + pad + view.y - w->scrollY;
        gfx->FillRect({view.x + pad, lineY, view.dx - (2 * pad), 1}, kGlossaryLine);
    }
}

//--- following the document

static PageCrop MakeCrop(int pageNo, RectF area) {
    PageCrop crop;
    crop.pageNo = pageNo;
    crop.area = area;
    return crop;
}

static void SetTitle(GlossaryWnd* w, WindowTab* tab) {
    Str title = Tr("Dictionary");
    if (tab && len(tab->filePath) > 0) {
        w->SetText(fmt("%s - %s", title, path::GetBaseNameTemp(tab->filePath)));
        return;
    }
    w->SetText(title);
}

// Lists the definitions again if the current document or they changed
static void RefreshGlossary(GlossaryWnd* w) {
    if (!IsMainWindowValid(w->win)) {
        w->ScheduleDelete();
        return;
    }
    WindowTab* tab = w->win->CurrentTab();
    DisplayModel* dm = tab ? tab->AsFixed() : nullptr;
    EngineBase* engine = dm ? dm->GetEngine() : nullptr;
    int gen = engine ? EngineMupdfGlossaryGen(engine) : 0;
    bool same = engine == w->engine && gen == w->gen;
    if (same && w->listId != 0) {
        return;
    }
    Vec<GlossaryItem> items;
    if (engine && !EngineMupdfGlossaryList(engine, items)) {
        return;
    }
    if (engine != w->engine) {
        w->scrollY = 0;
        if (engine) {
            engine->AddRef();
        }
        if (w->engine) {
            w->engine->Release();
        }
        w->engine = engine;
    }
    w->gen = gen;
    w->listId = ++gLastListId;
    DeleteRows(w);
    for (const GlossaryItem& item : items) {
        RectF term = item.term;
        term.Inflate(kTermMargin, kTermMargin);
        GlossaryRow row;
        row.term = MakeCrop(item.termPage, term);
        row.def = MakeCrop(item.defPage, item.def);
        VecAppend(w->rows, row);
    }
    SetTitle(w, tab);
    // lays out the new rows when painting
    w->laidOut = {};
    HwndInvalidate(w->hwnd);
}

//--- the window

static void OnGlossaryTimer(WindowBase::TimerEvent* ev) {
    RefreshGlossary((GlossaryWnd*)ev->w);
}

static void OnGlossaryWndProc(WindowBase::WndProcEvent* ev) {
    auto* w = (GlossaryWnd*)ev->w;
    if (ev->msg == WM_MOUSEWHEEL) {
        int lineDy = DpiScale(kGlossaryLineDy);
        int delta = GET_WHEEL_DELTA_WPARAM(ev->wparam);
        ScrollGlossary(w, w->scrollY - (delta * 3 * lineDy / WHEEL_DELTA));
        ev->didHandle = true;
        return;
    }
    if (ev->msg != WM_VSCROLL || ev->lparam != 0) {
        return;
    }
    int lineDy = DpiScale(kGlossaryLineDy);
    int y = w->scrollY;
    switch (LOWORD(ev->wparam)) {
        case SB_TOP:
            y = 0;
            break;
        case SB_BOTTOM:
            y = w->contentDy;
            break;
        case SB_LINEUP:
            y -= lineDy;
            break;
        case SB_LINEDOWN:
            y += lineDy;
            break;
        case SB_PAGEUP:
            y -= w->laidOut.dy;
            break;
        case SB_PAGEDOWN:
            y += w->laidOut.dy;
            break;
        case SB_THUMBTRACK:
        case SB_THUMBPOSITION:
            y = HIWORD(ev->wparam);
            break;
    }
    ScrollGlossary(w, y);
    ev->didHandle = true;
}

static void OnGlossaryKeyDown(KeyEvent* ev) {
    GlossaryWnd* w = gGlossaryWnd;
    if (!w) {
        return;
    }
    int lineDy = DpiScale(kGlossaryLineDy);
    int y = w->scrollY;
    switch (ev->vkey) {
        case VK_UP:
            y -= lineDy;
            break;
        case VK_DOWN:
            y += lineDy;
            break;
        case VK_PRIOR:
            y -= w->laidOut.dy;
            break;
        case VK_NEXT:
            y += w->laidOut.dy;
            break;
        case VK_HOME:
            y = 0;
            break;
        case VK_END:
            y = w->contentDy;
            break;
        default:
            return;
    }
    ScrollGlossary(w, y);
    ev->didHandle = true;
}

static void OnGlossaryBeforeDelete(GlossaryWnd* w) {
    if (gGlossaryWnd == w) {
        gGlossaryWnd = nullptr;
    }
}

void GlossaryWnd::OnClose(WindowBase::CloseEvent*) {
    ScheduleDelete();
}

// the frame owns this window: closing the frame destroys it
void GlossaryWnd::OnDestroy(WindowBase::DestroyEvent*) {
    ScheduleDelete();
}

// beside the frame if there is room, else over its right side
static Rect GlossaryWindowRect(HWND frame) {
    Rect work = PlatformWindowWorkArea(frame);
    Rect rc = PlatformWindowRect(frame);
    int dx = std::min(DpiScale(kGlossaryWindowDx), work.dx);
    int dy = std::min(DpiScale(kGlossaryWindowDy), work.dy);
    int x = limitValue(rc.Right(), work.x, std::max(work.x, work.Right() - dx));
    int y = limitValue(rc.y, work.y, std::max(work.y, work.Bottom() - dy));
    return {x, y, dx, dy};
}

static GlossaryWnd* CreateGlossaryWindow(MainWindow* win) {
    auto* w = new GlossaryWnd();
    w->win = win;
    w->closeOnEsc = true;
    w->closeOnCtrlW = true;
    w->onBeforeDelete = MkFunc0(OnGlossaryBeforeDelete, w);
    w->onClose = MkMethod1<GlossaryWnd, WindowBase::CloseEvent*, &GlossaryWnd::OnClose>(w);
    w->onDestroy = MkMethod1<GlossaryWnd, WindowBase::DestroyEvent*, &GlossaryWnd::OnDestroy>(w);
    w->onTimer = MkFunc1Void<WindowBase::TimerEvent*>(OnGlossaryTimer);
    w->onWndProc = MkFunc1Void<WindowBase::WndProcEvent*>(OnGlossaryWndProc);
    w->onKeyDown = MkFunc1Void<KeyEvent*>(OnGlossaryKeyDown);

    auto* view = new VirtCustom();
    view->onPaint = MkFunc1Void<VirtPaintCtx*>(PaintGlossary);
    w->layout = view;

    CreateCustomArgs args;
    args.owner = win->hwndFrame;
    args.className = WStr(kGlossaryClass);
    args.title = Tr("Dictionary");
    args.style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MAXIMIZEBOX | WS_VSCROLL;
    args.pos = GlossaryWindowRect(win->hwndFrame);
    args.visible = false;
    args.bgColor = kGlossaryBg;
    args.icon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(GetAppIconID()));
    w->CreateCustom(args);
    if (!w->hwnd) {
        delete w;
        return nullptr;
    }
    return w;
}

// one per app, showing the current document of the window it was opened from
void ShowGlossaryWindow(MainWindow* win) {
    if (!win) {
        return;
    }
    if (gGlossaryWnd && gGlossaryWnd->win == win) {
        ShowWindow(gGlossaryWnd->hwnd, SW_SHOWNORMAL);
        SetForegroundWindow(gGlossaryWnd->hwnd);
        return;
    }
    if (gGlossaryWnd) {
        gGlossaryWnd->ScheduleDelete();
    }
    GlossaryWnd* w = CreateGlossaryWindow(win);
    gGlossaryWnd = w;
    if (!w) {
        return;
    }
    w->DoLayout();
    RefreshGlossary(w);
    w->SetIsVisible(true);
    SetTimer(w->hwnd, kGlossaryTimerId, kGlossaryPollMs, nullptr);
    HwndSetFocus(w->hwnd);
}

// for tests: the list and how far its visible part is rendered
TempStr GlossaryWindowStateTemp() {
    GlossaryWnd* w = gGlossaryWnd;
    if (!w) {
        return fmt("open=0");
    }
    int nPending = 0;
    Rect view = {0, w->scrollY, w->laidOut.dx, w->laidOut.dy};
    for (const GlossaryRow& row : w->rows) {
        for (const PageCrop* crop : {&row.term, &row.def}) {
            bool visible = !crop->dst.Intersect(view).IsEmpty();
            nPending += visible && (!crop->bmp || crop->bmpZoom != crop->zoom) ? 1 : 0;
        }
    }
    str::Builder out;
    bool laidOut = !w->laidOut.IsEmpty();
    out.Append(fmt("open=1 entries=%d laidout=%d pending=%d dx=%d scroll=%d height=%d\n", len(w->rows), laidOut ? 1 : 0,
                   nPending, w->laidOut.dx, w->scrollY, w->contentDy));
    for (const GlossaryRow& row : w->rows) {
        out.Append(fmt("term=%d def=%d defdx=%d\n", row.term.pageNo, row.def.pageNo, row.def.dst.dx));
    }
    return ToStrTemp(out);
}
