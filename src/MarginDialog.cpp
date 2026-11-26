/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

// The notes margin dialog: the page in the middle of the room it can get, and a
// dot on each corner and side to drag it out
//
//   o ........ o ........ o      sides: up to half the page's width
//   :     +---------+     :      top and bottom: up to 5 ruled lines
//   o     |  page   |     o
//   :     +---------+     :
//   o ........ o ........ o

#include "base/Base.h"
#include "base/Pixmap.h"
#include "base/Win.h"
#include "gui/Dpi.h"
#include "gui/UIModels.h"
#include "gui/PlatformFont.h"
#include "gui/Gfx.h"
#include "gui/GuiColors.h"
#include "gui/Layout.h"
#include "gui/win/WinGui.h"
#include "gui/VirtCtrl.h"
#include "gui/VirtHost.h"
#include "Settings.h"
#include "DisplayMode.h"
#include "AppSettings.h"
#include "DocController.h"
#include "EngineBase.h"
#include "base/GuessFileType.h"
#include "EngineAll.h"
#include "DisplayModel.h"
#include "Annotation.h"
#include "TextSelection.h"
#include "Notifications.h"
#include "MainWindow.h"
#include "AIChatTypes.h"
#include "WindowTab.h"
#include "Theme.h"
#include "SumatraPDF.h"
#include "SumatraPDFCommon.h"
#include "SumatraDialogs.h"
#include "shared/PdfToolsCommon.h"
#include "Translations.h"
#include "MarginDialog.h"

constexpr float kPointsPerMm = 72.f / 25.4f;
// the most a margin can be on the screen's left / right and top / bottom
constexpr float kMaxSidePercent = 50.f;
constexpr float kMaxEndMm = 35.f;
constexpr int kPreviewDx = 460;
constexpr int kPreviewDy = 500;
constexpr int kPreviewPad = 14;
// room under the preview for the sizes
constexpr int kReadoutDy = 44;
constexpr int kHandleSize = 10;
// how close to a dot a click grabs it
constexpr int kHandleReach = 12;
constexpr int kHandleCount = 8;

constexpr Color kColPreviewBg = MkGray(0xe8);
constexpr Color kColPageEdge = MkGray(0x90);
constexpr Color kColHandle = MkRgb(0x1a, 0x73, 0xe8);
constexpr Color kColReadout = MkGray(0x20);

// which sides a dot moves, clockwise from the top left corner
constexpr u8 kLeft = 1 << (int)PageSide::Left;
constexpr u8 kTop = 1 << (int)PageSide::Top;
constexpr u8 kRight = 1 << (int)PageSide::Right;
constexpr u8 kBottom = 1 << (int)PageSide::Bottom;
constexpr u8 kHandleSides[kHandleCount] = {kLeft | kTop,     kTop,    kTop | kRight,   kRight,
                                           kRight | kBottom, kBottom, kBottom | kLeft, kLeft};

// sides here are those of the screen, indexed by PageSide
struct MarginWnd : WindowBase {
    MainWindow* win = nullptr;
    WindowTab* tab = nullptr;
    // the document the dialog was opened for, AddRef'd
    EngineBase* engine = nullptr;
    MarginPages pages{};
    // the page without margins, as large as it shows, in points
    SizeF page;
    Pixmap* bmp = nullptr;
    // percent of the page's width for left and right, mm for top and bottom
    float value[kPageSideCount] = {};
    float maxValue[kPageSideCount] = {};
    VirtCustom* preview = nullptr;
    // preview pixels per point and where the page is, set when painting
    float scale = 0;
    Rect pageRc;
    // the dot being dragged, -1 for none, and where in it the mouse took hold
    int dragged = -1;
    Point grip;

    ~MarginWnd() override;
    void OnPaint(VirtPaintCtx*);
    void OnMouseDown(VirtMouseEvent*);
    void OnMouseMove(VirtMouseEvent*);
    void OnMouseUp(VirtMouseEvent*);
    void OnSetCursor(VirtSetCursorEvent*);
    void OnCancel(VirtMouseEvent* ev = nullptr);
    void OnApply(VirtMouseEvent* ev = nullptr);
    void OnClose(WindowBase::CloseEvent*);
    void OnDestroy(WindowBase::DestroyEvent*);
};

static MarginWnd* gMarginWnd = nullptr;

MarginWnd::~MarginWnd() {
    FreePixmap(bmp);
    if (engine) {
        engine->Release();
    }
}

static bool IsSideways(int side) {
    return (PageSide)side == PageSide::Left || (PageSide)side == PageSide::Right;
}

//--- geometry

// a side's margin in points
static float RoomPt(const MarginWnd* w, int side, float value) {
    return IsSideways(side) ? w->page.dx * value / 100.f : value * kPointsPerMm;
}

static int RoomPx(const MarginWnd* w, int side) {
    return (int)lroundf(RoomPt(w, side, w->value[side]) * w->scale);
}

// the largest margins fit around the page, so the scale holds while dragging
static void FitPreview(MarginWnd* w, Rect area) {
    float room[kPageSideCount];
    for (int i = 0; i < kPageSideCount; i++) {
        room[i] = RoomPt(w, i, w->maxValue[i]);
    }
    float left = room[(int)PageSide::Left];
    float top = room[(int)PageSide::Top];
    float dx = left + w->page.dx + room[(int)PageSide::Right];
    float dy = top + w->page.dy + room[(int)PageSide::Bottom];
    int pad = DpiScale(kPreviewPad);
    area.dy -= DpiScale(kReadoutDy);
    area.Inflate(-pad, -pad);
    w->scale = std::min((float)area.dx / dx, (float)area.dy / dy);
    int x = area.x + (int)(((float)area.dx - (dx * w->scale)) / 2 + (left * w->scale));
    int y = area.y + (int)(((float)area.dy - (dy * w->scale)) / 2 + (top * w->scale));
    w->pageRc = {x, y, (int)(w->page.dx * w->scale), (int)(w->page.dy * w->scale)};
}

// the page with its margins
static Rect OuterRect(const MarginWnd* w) {
    Rect r = w->pageRc;
    int left = RoomPx(w, (int)PageSide::Left);
    int top = RoomPx(w, (int)PageSide::Top);
    r.x -= left;
    r.y -= top;
    r.dx += left + RoomPx(w, (int)PageSide::Right);
    r.dy += top + RoomPx(w, (int)PageSide::Bottom);
    return r;
}

static Point HandlePos(const MarginWnd* w, int i) {
    Rect r = OuterRect(w);
    u8 sides = kHandleSides[i];
    int x = r.x + (r.dx / 2);
    if (sides & (kLeft | kRight)) {
        x = (sides & kLeft) ? r.x : r.Right();
    }
    int y = r.y + (r.dy / 2);
    if (sides & (kTop | kBottom)) {
        y = (sides & kTop) ? r.y : r.Bottom();
    }
    return {x, y};
}

// the closest dot within reach of pt, -1 for none
static int HandleAt(const MarginWnd* w, Point pt) {
    int reach = DpiScale(kHandleReach);
    int best = -1;
    int bestDist = 0;
    for (int i = 0; i < kHandleCount; i++) {
        Point p = HandlePos(w, i);
        int dx = abs(p.x - pt.x);
        int dy = abs(p.y - pt.y);
        if (dx > reach || dy > reach) {
            continue;
        }
        if (best < 0 || dx + dy < bestDist) {
            best = i;
            bestDist = dx + dy;
        }
    }
    return best;
}

// moves the sides of the dragged dot to the mouse, in whole percents and mm
static void DragTo(MarginWnd* w, Point mouse) {
    Point at = {mouse.x - w->grip.x, mouse.y - w->grip.y};
    u8 sides = kHandleSides[w->dragged];
    Rect page = w->pageRc;
    int out[kPageSideCount] = {page.x - at.x, page.y - at.y, at.x - page.Right(), at.y - page.Bottom()};
    for (int i = 0; i < kPageSideCount; i++) {
        if (!(sides & (1 << i))) {
            continue;
        }
        float pt = (float)out[i] / w->scale;
        float v = IsSideways(i) ? pt * 100.f / w->page.dx : pt / kPointsPerMm;
        w->value[i] = limitValue(roundf(v), 0.f, w->maxValue[i]);
    }
    HwndInvalidate(w->hwnd);
}

//--- input and painting

void MarginWnd::OnMouseDown(VirtMouseEvent* ev) {
    dragged = ev->button == 0 ? HandleAt(this, ev->ptWindow) : -1;
    if (dragged < 0) {
        return;
    }
    Point p = HandlePos(this, dragged);
    grip = {ev->ptWindow.x - p.x, ev->ptWindow.y - p.y};
    ev->didHandle = true;
}

void MarginWnd::OnMouseMove(VirtMouseEvent* ev) {
    if (dragged < 0) {
        return;
    }
    DragTo(this, ev->ptWindow);
    ev->didHandle = true;
}

void MarginWnd::OnMouseUp(VirtMouseEvent* ev) {
    if (dragged < 0) {
        return;
    }
    DragTo(this, ev->ptWindow);
    dragged = -1;
    ev->didHandle = true;
}

void MarginWnd::OnSetCursor(VirtSetCursorEvent* ev) {
    Point pt = HwndGetCursorPos(hwnd);
    int i = dragged >= 0 ? dragged : HandleAt(this, pt);
    if (i < 0) {
        return;
    }
    u8 sides = kHandleSides[i];
    CursorId cursor = CursorId::Move;
    if (sides == kLeft || sides == kRight) {
        cursor = CursorId::SizeWE;
    } else if (sides == kTop || sides == kBottom) {
        cursor = CursorId::SizeNS;
    }
    UiSetCursor(cursor);
    ev->didHandle = true;
}

void MarginWnd::OnPaint(VirtPaintCtx* ctx) {
    Gfx* gfx = ctx->gfx;
    Rect area = ctx->bounds;
    FitPreview(this, area);
    gfx->FillRect(area, kColPreviewBg);

    Rect outer = OuterRect(this);
    gfx->FillRect(outer, kColWhite);
    if (bmp) {
        gfx->DrawPixmap(bmp, pageRc);
    }
    gfx->DrawRect(pageRc, kColPageEdge);
    gfx->DrawDashedRect(outer, kColHandle);

    int size = DpiScale(kHandleSize);
    for (int i = 0; i < kHandleCount; i++) {
        Point p = HandlePos(this, i);
        gfx->FillEllipse({p.x - (size / 2), p.y - (size / 2), size, size}, kColHandle);
    }

    int dy = DpiScale(kReadoutDy);
    Rect line = {area.x, area.Bottom() - dy, area.dx, dy / 2};
    TempStr sideways = fmt(Tr("Left %d%%      Right %d%%").s, (int)lroundf(value[(int)PageSide::Left]),
                           (int)lroundf(value[(int)PageSide::Right]));
    gfx->DrawText(sideways, line, gfxTextCenter | gfxTextVCenter, font, kColReadout);
    line.y += line.dy;
    TempStr ends = fmt(Tr("Top %d mm      Bottom %d mm").s, (int)lroundf(value[(int)PageSide::Top]),
                       (int)lroundf(value[(int)PageSide::Bottom]));
    gfx->DrawText(ends, line, gfxTextCenter | gfxTextVCenter, font, kColReadout);
}

//--- closing

void MarginWnd::OnCancel(VirtMouseEvent*) {
    ScheduleDelete();
}

void MarginWnd::OnApply(VirtMouseEvent*) {
    // the document may have been reloaded or closed under us
    DisplayModel* dm = nullptr;
    if (IsMainWindowValidAndNotClosing(win) && win->CurrentTab() == tab) {
        dm = tab->AsFixed();
    }
    if (!dm || dm->GetEngine() != engine) {
        ScheduleDelete();
        return;
    }
    PageMargins margins;
    for (int i = 0; i < kPageSideCount; i++) {
        int side = (int)PageSideOnScreen(dm, dm->CurrentPageNo(), (PageSide)i);
        if (IsSideways(i)) {
            margins.fraction[side] = value[i] / 100.f;
        } else {
            margins.points[side] = value[i] * kPointsPerMm;
        }
    }
    ScheduleDelete();
    SetNotesMarginsInTab(tab, pages, margins);
}

void MarginWnd::OnClose(WindowBase::CloseEvent*) {
    ScheduleDelete();
}

void MarginWnd::OnDestroy(WindowBase::DestroyEvent*) {
    ScheduleDelete();
}

static void OnMarginBeforeDelete(MarginWnd* w) {
    if (gMarginWnd == w) {
        gMarginWnd = nullptr;
    }
}

//--- opening

// the current page's size as shown, a picture of it and the margins it has
static bool ReadPage(MarginWnd* w, DisplayModel* dm) {
    int pageNo = dm->CurrentPageNo();
    RectF base;
    float room[kPageSideCount];
    if (!EngineMupdfPageMargins(w->engine, pageNo, &base, room)) {
        return false;
    }
    int rotation = dm->PageRotation(pageNo);
    bool turned = rotation == 90 || rotation == 270;
    w->page = turned ? SizeF(base.dy, base.dx) : SizeF(base.dx, base.dy);
    if (w->page.IsEmpty()) {
        return false;
    }
    for (int i = 0; i < kPageSideCount; i++) {
        float pt = room[(int)PageSideOnScreen(dm, pageNo, (PageSide)i)];
        w->value[i] = IsSideways(i) ? pt * 100.f / w->page.dx : pt / kPointsPerMm;
        // a margin that is already larger can stay or shrink
        float most = IsSideways(i) ? kMaxSidePercent : kMaxEndMm;
        w->maxValue[i] = std::max(most, w->value[i]);
    }
    float zoom = (float)DpiScale(kPreviewDy) / w->page.dy;
    RenderPageArgs args(pageNo, zoom, rotation, &base);
    w->bmp = w->engine->RenderPage(args);
    return true;
}

static bool CreateMarginDialog(MarginWnd* w, DisplayModel* dm) {
    Color colTxt = ThemeWindowTextColor();
    Color colBg = ThemeWindowControlBackgroundColor();
    PlatformFont* font = DlgUiFont(kToolDlgTextFontPx);
    w->SetFont(font);
    TempStr title = fmt("%s", Tr("Notes Margin: All Pages"));
    if (w->pages == MarginPages::Current) {
        title = fmt(Tr("Notes Margin: Page %s").s, dm->GetPageLabeTemp(dm->CurrentPageNo()));
    }
    if (!CreateToolDialog(w, w->win->hwndFrame, title, font, colTxt, colBg)) {
        return false;
    }

    auto* preview = new VirtCustom();
    preview->idealSize = {DpiScale(kPreviewDx), DpiScale(kPreviewDy)};
    preview->flags |= vwfCapturesMouse;
    preview->onPaint = MkMethod1<MarginWnd, VirtPaintCtx*, &MarginWnd::OnPaint>(w);
    preview->onMouseDown = MkMethod1<MarginWnd, VirtMouseEvent*, &MarginWnd::OnMouseDown>(w);
    preview->onMouseMove = MkMethod1<MarginWnd, VirtMouseEvent*, &MarginWnd::OnMouseMove>(w);
    preview->onMouseUp = MkMethod1<MarginWnd, VirtMouseEvent*, &MarginWnd::OnMouseUp>(w);
    preview->onSetCursor = MkMethod1<MarginWnd, VirtSetCursorEvent*, &MarginWnd::OnSetCursor>(w);
    w->preview = preview;

    auto* vbox = new VBox();
    vbox->alignCross = CrossAxisAlign::Stretch;
    vbox->AddChild(preview);
    VirtButton* cancel = NewDlgButton(w->hwnd, Tr("Cancel"), font, DlgButtonStyle::Outline, false);
    cancel->onClick = MkMethod1<MarginWnd, VirtMouseEvent*, &MarginWnd::OnCancel>(w);
    VirtButton* apply = NewDlgButton(w->hwnd, Tr("Apply"), font, DlgButtonStyle::Filled, true);
    apply->onClick = MkMethod1<MarginWnd, VirtMouseEvent*, &MarginWnd::OnApply>(w);
    vbox->AddChild(NewDlgFooter(cancel, apply));
    w->layout = vbox;

    SizeToLayout(w, w->layout, DpiScale(kPreviewDx), 0, w->win->hwndFrame);
    w->UpdateTheme();
    w->SetIsVisible(true);
    HwndSetFocus(w->hwnd);
    return true;
}

// Asks how far to grow the current page, or every page, and applies it
void ShowMarginDialog(WindowTab* tab, MarginPages pages) {
    DisplayModel* dm = tab && tab->win ? tab->AsFixed() : nullptr;
    EngineBase* engine = dm ? dm->GetEngine() : nullptr;
    if (!engine || !EngineSupportsAnnotations(engine) || gMarginWnd) {
        return;
    }
    auto* w = new MarginWnd();
    w->win = tab->win;
    w->tab = tab;
    w->pages = pages;
    w->engine = engine;
    engine->AddRef();
    w->closeOnEsc = true;
    w->onBeforeDelete = MkFunc0(OnMarginBeforeDelete, w);
    w->onClose = MkMethod1<MarginWnd, WindowBase::CloseEvent*, &MarginWnd::OnClose>(w);
    w->onDestroy = MkMethod1<MarginWnd, WindowBase::DestroyEvent*, &MarginWnd::OnDestroy>(w);
    if (!ReadPage(w, dm) || !CreateMarginDialog(w, dm)) {
        delete w;
        return;
    }
    gMarginWnd = w;
    RunModalWindow(w->hwnd, tab->win->hwndFrame);
}

// for tests: "state", "apply" or "cancel"
TempStr MarginDialogTestTemp(Str action) {
    MarginWnd* w = gMarginWnd;
    if (!w || w->deleteScheduled) {
        return fmt("open=0");
    }
    if (str::Eq(action, StrL("apply"))) {
        w->OnApply();
        return fmt("applied");
    }
    if (str::Eq(action, StrL("cancel"))) {
        w->OnCancel();
        return fmt("cancelled");
    }
    str::Builder out;
    // nothing to report until the first paint placed the dots
    out.Append(fmt("open=1 ready=%d hwnd=%d", w->scale > 0 ? 1 : 0, (int)HandleToLong(w->hwnd)));
    for (int i = 0; i < kPageSideCount; i++) {
        out.Append(fmt(" v%d=%d", i, (int)lroundf(w->value[i])));
    }
    out.Append(StrL("\n"));
    for (int i = 0; w->scale > 0 && i < kHandleCount; i++) {
        Point p = HandlePos(w, i);
        out.Append(fmt("handle=%d,%d\n", p.x, p.y));
    }
    return ToStrTemp(out);
}
