/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

struct WindowTab;
enum class MarginPages;

void ShowMarginDialog(WindowTab*, MarginPages);
TempStr MarginDialogTestTemp(Str action);
