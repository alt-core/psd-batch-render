# PSD Batch Render

Google スプレッドシートや CSV から取得した行データをもとに PSD テンプレートへ値を埋め込み、一括で書き出すためのツールです。Python スクリプト `psd_batch_render.py` がデータを取得・整形し、AppleScript 経由で Photoshop の JSX (`ps_dynamic_apply.jsx`) を起動して各レコードをレンダリングします。

## 処理の流れ
- `psd_batch_render.py` が Google スプレッドシートまたは CSV から行データを読み込みます。
- 各列はヘッダー名をそのままキーとして取り込み、`filename` 列だけは出力ファイル名に使用します（設定で上書き可能；空の場合は行番号から自動生成）。
- 変換済みの JSON や PSD テンプレート、出力先ディレクトリ、書き出し形式 (PNG / JPG) などの情報を引数に Photoshop の AppleScript (`osascript`) を実行し、`ps_dynamic_apply.jsx` を呼び出します。
- JSX がテンプレート PSD を複製し、各レイヤーの命名規則に従ってテキスト・画像・表示非表示を更新した上で、指定された形式で書き出します。

## 実行方法
- Photoshop の Dock 上の表示名を確認しておきます。
- Python 3.9 以上を用意し、必要に応じて仮想環境を作成します（例: `python3 -m venv .venv && source .venv/bin/activate`）。
- 依存ライブラリをインストールします: `pip install -r requirements.txt`
- 実行は CLI での引数指定が前提です。例:
  - 非公開シートをサービスアカウントで読み込む場合: `python psd_batch_render.py template.psd --gsheet-private <URL-or-ID> --gaccount-json key.json --worksheet Sheet1 --out ./out --format png`
  - 公開シートを CSV として読み込む場合: `python psd_batch_render.py template.psd --gsheet <URL-or-ID> --worksheet Sheet1 --out ./out`
- 主な引数（`--gsheet` / `--gsheet-private` / `--csv` のいずれかを必ず指定）
  - 位置引数 `template`: テンプレート PSD のパス。
  - `--gsheet`: 公開設定されたスプレッドシートの URL または ID。`--worksheet` でシート名を指定（省略時は `Sheet1`）。
  - `--gsheet-private`: サービスアカウントで保護シートを読む場合に指定。
  - `--csv`: ローカル CSV を読み込む場合に指定（ヘッダー行付き UTF-8 を想定）。
  - `--gaccount-json`: Google API のサービスアカウント JSON（`--gsheet-private` 利用時に指定）。
  - `--worksheet`: シートを名前で指定（省略時は `Sheet1`）。
  - `--table`: 1列目をテーブル名とする特殊モード。該当テーブルのヘッダーと行だけを読み込みます。
  - `--out`: 生成画像の出力ディレクトリ（無指定時は `./out`）。
  - `--format`: 既定の出力形式（`png` / `jpg`、個別の出力ファイル名で拡張子が指定されていればそちらが優先）。
  - `--field-<name>`: 任意のフィールド名にテンプレート文字列を割り当て、列値を組み合わせて新しい値を作成（後述）。
  - `--jpg-quality`: JPG 出力時の品質 (0-12)。
  - `--scale-percent`: 書き出し前に PSD を縮小／拡大（100 で変更なし）。
  - `--tmp-json`: Photoshop に渡す中間 JSON の保存先（未指定時はシステムの一時ディレクトリ内に `psd_batch_render.json` を生成）。
  - `--photoshop-app`: 呼び出す Photoshop アプリ名（例: `Adobe Photoshop 2025`）。

### フィールドテンプレート（`--field-<name>`）
- 任意のフィールド名に対し、`--field-title "{title_jp} {subtitle}"` のように Python の `str.format` 形式で値を指定できます。テンプレートで参照できるのは元データの列名（英数字とアンダースコア推奨）と、予約フィールド `__row_index`（1始まり）、`__default_ext`（例: `png`）、`__raw_filename`（元の `filename` 列値）です。
- 同じフィールド名を複数回指定した場合は後から指定した値が優先されます。
- 例: 行番号とタイトルでファイル名を生成する場合
  ```sh
  python psd_batch_render.py template.psd --csv data.csv \
    --field-filename "{__row_index:03d}_{title}.png"
  ```
  上記では既存の `filename` 列があっても新しいテンプレート結果で上書きされます。

## レイヤー命名とキーの対応
- スプレッドシートの各列ヘッダー（例: `title`, `logo`, `bannerVariant`）がそのままデータのキーになります。
- PSD ではレイヤー名に `text:<key>`、`image:<key>`、`toggle:<key>`、`switch:<group>` のようなプレフィクスを付け、シートの列名と結び付けます。

## text レイヤー
- 例として、シートに `title` 列があれば `text:title` レイヤーへ内容が流し込まれます。
- 空文字列は既存テキストを上書きして消去します。列自体が存在しない場合はテンプレートの内容を保持します。
- スクリプトが自動的に段落テキストへ変換し、枠から溢れた場合は「トラッキングの詰め → 横幅スケール縮小 → フォントサイズ縮小」の順で最大 `FIT_MAX_ITER` 回調整します（定数は JSX 冒頭で変更可能）。
  - `FIT_MIN_TRACKING` まで 5pt 刻みで詰め、それでも入らない場合に `FIT_MIN_HSCALE` まで横幅を縮めます。
  - 最後に `FIT_MIN_SIZE_PT` を下限とする二分探索でフォントサイズを決定します。最小値でも入らない場合は枠外へ溢れるため、文言の短縮や枠の拡大で対応してください。

## image レイヤー
- PSD のスマートオブジェクトに `image:logo` のような名前を付けると、シートの `logo` 列で指定したファイルへ差し替えます。
- 値が空の場合は差し替えを行わず、テンプレートの画像を保持します。
- パスは以下の順で解決されます。
  1. `~/` 始まりはホームディレクトリ基準。
  2. 絶対パスはそのまま利用。
  3. 相対パスは Python スクリプト実行ディレクトリ → テンプレ PSD の親ディレクトリ → JSON ファイルの出力先ディレクトリの順で探索し、最初に見つかったファイルを使用します。

## toggle レイヤー
- `toggle:cta` のようなレイヤーは、シートの `cta` 列が真値 (`1`, `true`, `yes`, `on`, `y`) の場合に表示し、それ以外（`0`, `false`, `no`, `off`, `n`, 空文字）は非表示にします。
- 列が無い場合はテンプレートの可視状態を維持します。

## switch レイヤー
- レイヤーセットを `switch:layout` のように命名し、切り替えたいパターンごとに `case:basic`, `case:premium` と名付けた子レイヤー（セットでも可）を置きます。対応するシート列 `layout` の値と一致したケースだけが表示されます。
- 値が空文字列または列が存在しない場合は状態を変更せず、テンプレートの可視状態（既定値）がそのまま使われます。
- `case:` を付けていない子レイヤーはスクリプトが触れないため、常時表示したい装飾をそのまま配置できます。

## 特殊な設定：１つのシートに複数のテーブルを配置する
1つのシートで複数のデータ差し込み用のテーブルを管理したい場合、1列目をテーブル名として扱う特殊なモードがあります。
1列目が入っている行を新規テーブルのヘッダ行として扱い、1列目をテーブル名、2列目以降をそのテーブルのフィールド名として扱います。
1列目が空の間は、同じテーブルが継続していると見なします。
このモードで扱う場合 `--table` 引数で処理したいテーブル名を指定します。
