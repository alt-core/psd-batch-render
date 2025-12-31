import argparse, csv, io, json, re, subprocess, tempfile, sys
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

# ====== 設定 ======
OUT_DIR              = "./out"
FORMAT               = "png"   # "png" or "jpg"
JPG_QUALITY          = 10      # 0-12 (jpg時のみ)
SCALE_PERCENT        = 100     # 画像書き出し前にリサイズする割合（100=変更なし）
PHOTOSHOP_APP_NAME   = "Adobe Photoshop 2025"
TMP_JSON             = str(Path(tempfile.gettempdir()) / "psd_batch_render.json")

JSX_PATH             = "ps_dynamic_apply.jsx"


class FormatProxy(str):
    """str.format 用の値。整数フォーマット指定子を許容する簡易ラッパー。"""

    def __new__(cls, value):
        return super().__new__(cls, value)

    def __format__(self, format_spec):
        try:
            return super().__format__(format_spec)
        except ValueError as exc:
            try:
                int_value = int(str(self))
            except ValueError:
                raise exc
            return format(int_value, format_spec)


class SafeFormatDict(dict):
    """str.format_map 用の辞書。存在しないキーは空文字を返しつつ警告する。"""

    def __init__(self, data, warn_missing):
        super().__init__(data)
        self._warn_missing = warn_missing

    def __missing__(self, key):
        if self._warn_missing:
            self._warn_missing(key)
        return ""

def parse_args():
    parser = argparse.ArgumentParser(description="Batch render PSD variants from Google Sheets or CSV data")
    parser.add_argument("template", help="Path to template PSD")
    parser.add_argument("--gaccount-json", dest="service_account_json")
    parser.add_argument("--gsheet", dest="gsheet_public")
    parser.add_argument("--gsheet-private", dest="gsheet_private")
    parser.add_argument("--csv", dest="csv_path")
    parser.add_argument("--worksheet", dest="worksheet_name")
    parser.add_argument("--table", dest="table_name")
    parser.add_argument("--out", dest="out_dir", default=OUT_DIR)
    parser.add_argument("--format", dest="fmt", default=FORMAT)
    parser.add_argument("--jpg-quality", dest="jpg_quality", type=int, default=JPG_QUALITY)
    parser.add_argument("--scale-percent", dest="scale_percent", type=float, default=SCALE_PERCENT)
    parser.add_argument("--tmp-json", dest="tmp_json", default=TMP_JSON)
    parser.add_argument("--photoshop-app", dest="photoshop_app", default=PHOTOSHOP_APP_NAME)

    known_args, unknown_args = parser.parse_known_args()

    field_templates = []
    idx = 0

    while idx < len(unknown_args):
        token = unknown_args[idx]
        if token.startswith("--field-"):
            remainder = token[len("--field-"):]
            if not remainder:
                parser.error("--field- 引数のフィールド名が空です")

            if "=" in remainder:
                field_name, value = remainder.split("=", 1)
                if not field_name:
                    parser.error(f"{token} のフィールド名が空です")
                if not value:
                    parser.error(f"{token} の値が空です")
                field_templates.append((field_name, value))
                idx += 1
                continue

            if idx + 1 >= len(unknown_args):
                parser.error(f"{token} に値を指定してください")
            value = unknown_args[idx + 1]
            if not value or value.startswith("--"):
                parser.error(f"{token} の値が空です")
            field_templates.append((remainder, value))
            idx += 2
            continue

        parser.error(f"不明な引数です: {token}")

    known_args.field_templates = field_templates
    return known_args

def resolve_path(value, base):
    if value is None:
        return None
    p = Path(value).expanduser()
    if p.is_absolute():
        return p.resolve()
    return (base / p).resolve()


def extract_spreadsheet_id(url_or_id: str) -> str:
    m = re.search(r"/d/([a-zA-Z0-9-_]+)", url_or_id)
    if m:
        return m.group(1)
    return url_or_id


def download_public_sheet(spreadsheet_ref: str, sheet_name: str) -> list:
    spreadsheet_id = extract_spreadsheet_id(spreadsheet_ref)
    if not spreadsheet_id:
        raise ValueError("--gsheet の値を正しく指定してください")
    target_sheet = sheet_name or "Sheet1"
    url = f"https://docs.google.com/spreadsheets/d/{spreadsheet_id}/gviz/tq?tqx=out:csv&sheet={quote(target_sheet)}"
    with urlopen(url) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Failed to download public sheet (status {resp.status})")
        data = resp.read().decode("utf-8-sig")
    reader = csv.reader(io.StringIO(data))
    return [row for row in reader]

# ====== Google Sheets 読み取り ======
def extract_table_records_from_values(values, table_name: str):
    start_idx = None

    for idx, row in enumerate(values):
        first = (row[0].strip() if row and len(row) > 0 else "")
        if not first:
            continue
        if first == table_name:
            start_idx = idx
            break

    if start_idx is None:
        return []

    headers = [str(cell).strip() for cell in values[start_idx][1:]]
    records = []

    for row in values[start_idx + 1:]:
        first = (row[0].strip() if row and len(row) > 0 else "")
        if first:
            break

        entries = row[1:1 + len(headers)]
        if not any(str(cell).strip() for cell in entries):
            continue

        record = {}
        for header, cell in zip(headers, entries):
            if not header:
                continue
            record[header] = cell

        if record:
            records.append(record)

    return records


def extract_table_records(sheet, table_name: str):
    values = sheet.get_all_values()
    return extract_table_records_from_values(values, table_name)


def values_to_records(values):
    if not values:
        return []
    headers = [str(h).strip() for h in values[0]]
    records = []
    for row in values[1:]:
        if not any(str(cell).strip() for cell in row):
            continue
        record = {}
        for idx, header in enumerate(headers):
            if not header:
                continue
            value = row[idx] if idx < len(row) else ""
            record[header] = value
        if record:
            records.append(record)
    return records

def sanitize_filename(name: str) -> str:
    s = re.sub(r'[\\/:*?"<>|]+', "_", name).strip()
    return s or "untitled"

def normalize_ext(filename: str, fmt: str) -> str:
    base = re.sub(r'\.[^.]+$', '', filename)
    m = re.search(r'\.([^.]+)$', filename)
    if m:
        ext = m.group(1).lower()
        if ext in {"png", "jpg"}:
            return f"{base}.{ext}"
    return f"{base}.{fmt.lower()}"

def normalize_cell_value(val) -> str:
    if val is None: return ""
    return str(val).replace("\r\n", "\n").replace("\r", "\n")

def main():
    args = parse_args()

    script_dir = Path(__file__).resolve().parent
    cwd = Path.cwd()

    jsx_path = (script_dir / Path(JSX_PATH).name).resolve()
    service_account_json = resolve_path(args.service_account_json, cwd)
    gsheet_public = (args.gsheet_public or "").strip()
    gsheet_private = (args.gsheet_private or "").strip()
    csv_path = (args.csv_path or "").strip()

    sources = [bool(gsheet_public), bool(gsheet_private), bool(csv_path)]
    if sum(sources) > 1:
        raise ValueError("--gsheet / --gsheet-private / --csv は同時に指定できません")
    if sum(sources) == 0:
        raise ValueError("--gsheet / --gsheet-private / --csv のいずれかを指定してください")

    csv_file = resolve_path(csv_path, cwd) if csv_path else None
    template_arg = args.template.strip()
    if not template_arg:
        raise ValueError("テンプレート PSD のパスを指定してください")
    template_psd = resolve_path(template_arg, cwd)
    out_dir = resolve_path(args.out_dir, cwd)
    tmp_json = resolve_path(args.tmp_json, cwd)

    fmt = (args.fmt or FORMAT).lower()
    if fmt not in {"png", "jpg"}:
        fmt = FORMAT
    scale_percent = args.scale_percent if args.scale_percent else SCALE_PERCENT
    if scale_percent <= 0:
        scale_percent = SCALE_PERCENT

    worksheet_name = (args.worksheet_name or "").strip()
    table_name = (args.table_name or "").strip() or None

    field_templates = getattr(args, "field_templates", [])
    missing_template_keys = set()

    def warn_missing_field(key: str):
        if key not in missing_template_keys:
            missing_template_keys.add(key)
            print(f"WARNING: テンプレートで参照されたフィールド '{key}' はデータに存在しません", file=sys.stderr)

    if csv_file:
        with open(csv_file, newline='', encoding='utf-8') as f:
            reader = csv.reader(f)
            values = [row for row in reader]
        if table_name:
            rows = extract_table_records_from_values(values, table_name)
        else:
            rows = values_to_records(values)
    elif gsheet_public:
        values = download_public_sheet(gsheet_public, worksheet_name or "Sheet1")
        if table_name:
            rows = extract_table_records_from_values(values, table_name)
        else:
            rows = values_to_records(values)
    else:
        import gspread
        from google.oauth2.service_account import Credentials

        if service_account_json is None:
            raise ValueError("--gsheet-private を使う場合は --gaccount-json を指定してください")
        scopes = ["https://www.googleapis.com/auth/spreadsheets.readonly"]
        creds = Credentials.from_service_account_file(str(service_account_json), scopes=scopes)
        gc = gspread.authorize(creds)

        sheet_ref = gsheet_private
        sh = gc.open_by_url(sheet_ref) if sheet_ref.startswith("http") else gc.open_by_key(sheet_ref)
        if worksheet_name:
            ws = sh.worksheet(worksheet_name)
        else:
            ws = sh.get_worksheet(0)

        rows = extract_table_records(ws, table_name) if table_name else ws.get_all_records()

    records = []
    for idx, row in enumerate(rows, 2):
        base_values = {}
        for k, v in row.items():
            key = str(k).strip()
            if not key: continue
            if v is None: continue
            base_values[key] = normalize_cell_value(v)

        values = {k: v for k, v in base_values.items() if k != "filename"}
        raw_filename = base_values.get("filename", "").strip()
        row_index_value = idx - 1

        context_data = {k: FormatProxy(v) for k, v in base_values.items()}
        context_data["filename"] = FormatProxy(raw_filename)
        context_data["__row_index"] = row_index_value
        context_data["__default_ext"] = fmt
        context_data["__raw_filename"] = raw_filename

        context = SafeFormatDict(context_data, warn_missing_field)
        filename_value = raw_filename

        for field_name, template in field_templates:
            try:
                rendered = template.format_map(context)
            except ValueError as exc:
                raise ValueError(f"--field-{field_name} のテンプレートが不正です: {exc}") from exc

            normalized = normalize_cell_value(rendered)
            context[field_name] = FormatProxy(normalized)

            if field_name == "filename":
                filename_value = normalized.strip()
            else:
                values[field_name] = normalized

        if not filename_value:
            filename_value = f"row_{row_index_value}"

        filename_value = sanitize_filename(filename_value)
        rec = {
            "values": values,
            "filename": normalize_ext(filename_value, fmt),
        }
        records.append(rec)

    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_json.parent.mkdir(parents=True, exist_ok=True)
    with open(tmp_json, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)

    base_dir = str(cwd)
    photoshop_app_name = args.photoshop_app
    jpg_quality = args.jpg_quality
    scale_percent_str = str(scale_percent)

    applescript = f'''
tell application "{photoshop_app_name}"
    activate
    do javascript file (POSIX file "{jsx_path}") ¬
        with arguments {{"{tmp_json}", "{template_psd}", "{out_dir}", "{fmt}", "{jpg_quality}", "{base_dir}", "{scale_percent_str}"}}
end tell
'''
    subprocess.run(["osascript", "-l", "AppleScript", "-e", applescript], check=True)
    print(f"OK: wrote {len(records)} file(s) to {out_dir}")


if __name__ == "__main__":
    main()
