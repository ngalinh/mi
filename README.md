# Doraemi Bot — Tự động báo hàng về VN qua Zalo (Salework)

Chatbot tự động thông báo "hàng đã về kho VN" cho khách, gồm 3 phần như yêu cầu:

1. **Dashboard** hiển thị danh sách hàng về (lấy từ API website — hiện dùng dữ liệu MOCK, ráp API thật sau).
2. **Trang lịch sử báo** — log mọi lượt nhắn tin (thành công/thất bại, nội dung, thời gian).
3. **Automation Playwright** trên trang quản lý **Zalo Basso** (`https://zalo.basso.vn`, giao diện Vuetify), port y hệt flow Zalo của [Xeko](https://github.com/ngalinh/Xeko). (Trước đây dùng `zalo.salework.net` — vẫn override được qua `SALEWORK_URL`.)

## Kiến trúc (giống Xeko)

```
┌────────────────────────┐       HTTP (tunnel/localhost)      ┌──────────────────────────┐
│  server/  (ai.basso.vn) │  ──── POST /api/zalo/send ───────▶ │ local-runner/ (máy có Chrome)│
│  • Dashboard + Reports  │  ◀─── poll /api/job/:id  ───────── │ • Playwright persistent ctx │
│  • bassoApi (đọc orders)│                                    │ • Điều khiển zalo.basso.vn  │
│  • SQLite log lịch sử   │                                    │ • Lưu session đăng nhập     │
└────────────────────────┘                                    └──────────────────────────┘
```

- **server/**: Express, phục vụ web + API, lưu lịch sử (SQLite). Có thể deploy lên server.
- **local-runner/**: chạy trên **máy Windows có trình duyệt**, giữ session đăng nhập Salework, thực thi automation. POST trả `jobId`, client poll kết quả (tránh timeout qua tunnel).

> Vì sao tách? Session đăng nhập Zalo/Salework cần ở máy "thật" để tránh bị chặn và giữ đăng nhập lâu dài — đúng pattern Xeko.

## Cài đặt

```powershell
npm install
npm run install:browser   # tải Chromium cho Playwright
copy .env.example .env     # rồi sửa .env
```

Trong `.env` đặt `API_KEY` (chuỗi ngẫu nhiên, giống nhau cho cả 2 process).

## Chạy

### 1) Local-runner (máy có Chrome) — đăng nhập Salework lần đầu
```powershell
npm run local:debug        # mở cửa sổ browser (HEADLESS=false)
```
Lần đầu hãy mở `https://zalo.basso.vn` trong cửa sổ browser do bot bật lên và **đăng nhập thủ công 1 lần**. Session được lưu vào `playwright-data/salework-default/` nên các lần sau không phải login lại.

> Tip: profile mặc định là `default`. Mỗi account Salework/Zalo nên dùng 1 profile riêng (truyền `profile` khi gọi `/api/notify`).

### Đăng nhập tự động Zalo Basso (session chỉ giữ ~1 tuần) 🆕

Zalo Basso chỉ lưu session đăng nhập trong mỗi profile **khoảng 1 tuần**, hết hạn là phải đăng
nhập lại. Để khỏi làm tay mỗi tuần, lưu **tài khoản + mật khẩu** đăng nhập Zalo Basso, runner sẽ
**tự điền form + bấm "Đăng nhập"** khi phát hiện session đã hết.

**Khai báo tài khoản/mật khẩu:**

- **Dùng chung 1 tài khoản cho mọi profile** (trường hợp phổ biến — tất cả profile Zalo của nhân
  viên đăng nhập qua **cùng 1 tài khoản ZaloCRM**): chỉ cần đặt **1 lần** trong `.env` của runner,
  áp dụng cho **mọi** profile:
  ```
  SALEWORK_LOGIN_USER=...      # email đăng nhập zalo.basso.vn
  SALEWORK_LOGIN_PASS=...      # mật khẩu
  ```
- **Theo từng nhân viên** (chỉ khi có profile dùng tài khoản KHÁC — ưu tiên hơn `.env`): dashboard
  → *Cài đặt → Tài khoản* → mở account Zalo, điền **Tài khoản/Mật khẩu đăng nhập Zalo Basso**. Mật
  khẩu **không bao giờ** trả ngược ra API (ẩn khỏi `/api/accounts`); khi sửa để trống ô mật khẩu =
  giữ nguyên mật khẩu cũ.

**Khi nào tự đăng nhập chạy:**
- **Ngay lúc gửi**: nếu mở trang chat mà gặp form đăng nhập, runner tự đăng nhập rồi tiếp tục gửi
  (không mất lượt). Không có credential (hoặc gặp OTP/captcha) → báo lỗi `CHUA_DANG_NHAP` rõ ràng
  để đăng nhập thủ công (`npm run login`).
- **Lúc bấm "Kiểm tra"** kết nối account (`/api/accounts/:key/check`): tự đăng nhập lại nếu hết hạn.
- **Không kiểm tra định kỳ**: không có lượt mở browser sau 30 giây khởi động hoặc mỗi 12 giờ. Khi không có đơn, runner không mở browser để kiểm tra phiên. Các biến `SESSION_KEEPALIVE` / `SESSION_KEEPALIVE_MS` cũ không còn tác dụng, kể cả `SESSION_KEEPALIVE=true`.
- **Nút "Đăng nhập"** trên UI (mở Chromium): tự điền sẵn tài khoản/mật khẩu, NV chỉ cần bấm đăng
  nhập / xử lý xác minh nếu có.

> Chỉ tự động được khi Zalo Basso đăng nhập bằng **tài khoản + mật khẩu**. Nếu bước đăng nhập có
> **OTP/captcha**, runner điền sẵn tài khoản/mật khẩu nhưng bước xác minh vẫn cần làm tay 1 lần.

### 2) Server (dashboard)
```powershell
npm run server
```
Mở http://localhost:8080 — dashboard "Hàng về VN".

### Chung 1 máy?
Để mặc định `PLAYWRIGHT_LOCAL_URL=http://localhost:8090` là chạy chung máy được luôn. Nếu local-runner ở máy khác sau NAT, dùng tunnel:
```powershell
# ví dụ với cloudflared / ngrok
ngrok http 8090
# rồi đặt PLAYWRIGHT_LOCAL_URL = URL tunnel trong .env của server
```

## Luồng hoạt động

1. Dashboard gọi `GET /api/orders` → bảng hàng về.
2. Chọn các đơn **"Chưa báo"** (hoặc bấm 📣 ở 1 dòng để xem/sửa nội dung trước khi gửi).
3. `POST /api/notify { orderIds, messageOverride? }` → server build tin nhắn → forward xuống local-runner → Playwright tìm khách theo SĐT/tên trên Salework và gửi.
4. Mỗi lượt được ghi vào **Lịch sử báo** (`/reports.html`).

## Tự động báo hàng (auto-notify) 🆕

> 📄 Sơ đồ toàn bộ luồng A→Z: xem [`docs/FLOW.md`](docs/FLOW.md).

![Sơ đồ luồng Doraemi Bot](docs/flow.png)


Không cần bấm tay: cứ có đơn **"Chưa báo"** (`not_sent` = hàng đã về kho) là hệ thống tự
build tin nhắn + gửi qua Zalo. Có **chống gửi trùng** (mỗi đơn chỉ tự gửi 1 lần thành công;
gửi lỗi sẽ thử lại tối đa `AUTO_NOTIFY_MAX_RETRIES` lần rồi thôi — tránh spam khi runner offline).

**2 cách kích hoạt** (dùng chung 1 luồng):

1. **Poller định kỳ** — server tự quét mỗi `AUTO_NOTIFY_INTERVAL_MS` (mặc định 1 phút).
   Bật bằng `.env`:
   ```
   AUTO_NOTIFY=true
   AUTO_NOTIFY_INTERVAL_MS=60000
   AUTO_NOTIFY_PROFILE=default
   ```
   Hoặc bật/tắt ngay trên dashboard qua badge **"Tự động"** (góc trên phải).

2. **Webhook real-time** — để website Basso gọi sang **ngay khi có hàng về**:
   ```
   POST /api/webhook/arrived
   Header (tùy chọn): x-webhook-secret: <AUTO_NOTIFY_WEBHOOK_SECRET>
   ```
   Server sẽ quét + gửi ngay, trả tóm tắt `{ scanned, candidates, sent, failed }`.
   Lượt webhook **đọc tươi từ Basso** (bỏ qua cache 30s) để thấy NGAY đơn vừa về. Handler
   **không đọc body** — chỉ cần Basso "ping"; secret so khớp constant-time, miễn trừ gateway
   secret. Không phụ thuộc `AUTO_NOTIFY` bật/tắt (vẫn tôn trọng `autoEnabled` từng NV).

> Điều kiện gửi 1 đơn: trạng thái `not_sent`. Việc khách có Zalo hay không được
> xác định lúc gửi (tìm hội thoại theo SĐT trên Salework); không thấy thì báo lỗi.

**Cơ chế chống sai (đã kiểm thử):**
- **Khóa chống trùng ổn định**: dedup theo `customerId:dateInventory` (khóa thật của 1 dòng
  hàng về), không phụ thuộc field `id` (API thật có thể không trả) → không bị "gửi 1 đơn rồi
  bỏ hết".
- **Không gửi trùng với báo tay**: dashboard loại đơn bot đã gửi khỏi "Báo hàng loạt" (vẫn hiện
  badge 🤖) → khách không nhận 2 lần dù web vẫn `not_sent`.
- **Quét hết các trang** `not_sent` trong mỗi lượt → không bỏ sót khi có >100 đơn chờ.
- **Runner offline → bỏ cả lượt, KHÔNG trừ lượt thử**; lỗi mạng/timeout giữa chừng cũng không
  trừ → tự gửi lại nguyên vẹn khi runner online lại (chỉ lỗi cấp-đơn mới tính `maxRetries`).
- **Khớp chắc chắn (strict)**: bot chỉ gửi khi tìm đúng hội thoại theo tên/SĐT, KHÔNG "lấy đại
  đơn trên cùng" như gửi tay → tránh gửi nhầm khách khi không có người soát.
- **Không gửi chồng tay ↔ tự động**: hai luồng dùng chung 1 khóa (`server/lock.js`) nên chạy
  tuần tự, không cùng gửi 1 đơn. Báo tay thành công cũng ghi dấu `manual` vào bảng dedup →
  bot không gửi lại, kể cả khi không cập nhật web Basso. (Đã test bắn đồng thời: mỗi khách
  chỉ nhận đúng 1 tin.)
- **Bật auto = chỉ báo đơn về TỪ ĐÓ trở đi** (`AUTO_NOTIFY_ONLY_NEW=true`, mặc định): khi 1
  nhân viên bật "Tự động báo" cho tài khoản của mình, hệ thống đóng dấu mốc `autoEnabledAt`.
  Bot **bỏ qua đơn tồn đọng về TRƯỚC ngày bật** (so theo `date_inventory`) → tránh nhắn trùng
  loạt khách cũ đã xử lý tay trong lúc auto còn tắt. Đơn về từ ngày bật trở đi mới được tự
  gửi. Muốn bot gửi cả tồn đọng (hành vi cũ) thì đặt `AUTO_NOTIFY_ONLY_NEW=false`. Tài khoản
  đã bật auto từ trước (chưa có mốc) giữ nguyên hành vi cũ tới lần bật/tắt kế tiếp.
- **Cô lập theo nhân viên** (`AUTO_NOTIFY_REQUIRE_ACCOUNT=true`): bot **chỉ tự gửi đơn khớp
  đúng 1 tài khoản Zalo đang bật auto** (`staffId`/tên khớp NV); đơn không khớp account nào
  (rơi về mặc định) hoặc account tắt auto đều bỏ qua. Tiện để **test 1 NV**: bật auto cho 1
  account là chỉ NV đó được gửi, khỏi phải đi tắt từng account chưa map. Mặc định `false` (đơn
  không khớp vẫn gửi bằng account mặc định như cũ).

**Bot gửi xong ĐẨY trạng thái "Đã báo hàng" về web Basso** như luồng báo tay (mặc định
`AUTO_NOTIFY_UPDATE_WEB=true`, tuân theo `AUTO_UPDATE_STATUS`). Đồng thời vẫn đánh dấu
trong mi qua bảng `auto_notified`, và dashboard hiển thị badge **🤖 Bot đã gửi** (kèm giờ
gửi) ở cột trạng thái để phân biệt rõ với báo tay. Muốn bot CHỈ đánh dấu trong mi mà không
đụng vào web thì đặt `AUTO_NOTIFY_UPDATE_WEB=false` (khi đó đơn giữ nhãn web gốc).

## Gửi bằng tài khoản Zalo theo nhân viên 🆕

Bối cảnh: tất cả nhân viên đăng nhập **cùng 1 link Salework** (`salework.net/login/user18`),
nhưng trong chat `zalo.salework.net` mỗi người là **một tài khoản Zalo riêng**, chọn qua
dropdown. Hai khái niệm trong code tách biệt:

- **`profile`** = một *phiên đăng nhập Salework* (lưu ở `playwright-data/salework-<profile>/`).
  Dùng chung 1 login user18 ⇒ **chỉ cần 1 profile** (`default`), đăng nhập 1 lần (`npm run login`).
- **`account`** = *tài khoản Zalo nào* được chọn trong dropdown trước khi gửi
  (`local-runner/salework.js` → `selectZaloAccount`).

Để **mỗi đơn tự gửi bằng Zalo của nhân viên phụ trách**, khai báo ánh xạ trong `.env` của server:

```
# key = user_id NV (ưu tiên) hoặc tên NV; value = TÊN account Zalo trong dropdown Salework
ZALO_ACCOUNT_MAP={"18":"Zalo Linh","25":"Zalo Hà"}
```

Thứ tự ưu tiên chọn account khi gửi (cả báo tay lẫn tự động):
1. `account` truyền thẳng vào lệnh (nếu có).
2. **Ánh xạ theo nhân viên** (`ZALO_ACCOUNT_MAP`, khớp `userId` rồi tới tên `staff`).
3. Account mặc định: `AUTO_NOTIFY_ACCOUNT` (tự động) / `DEFAULT_ZALO_ACCOUNT` ở runner (báo tay).

Kiểm tra nhanh số NV đã map ở `GET /api/health` → `zaloAccountMapped`. Tên account phải **khớp
đúng** tên hiện trong dropdown Salework, nếu không `selectZaloAccount` báo `KHONG_THAY_TAI_KHOAN_ZALO`.

**Xem 1 profile đang đăng nhập những Zalo nào** (chạy trên máy runner, dùng session đã lưu):

```powershell
npm run accounts              # profile mặc định "default"
npm run accounts -- ten_acc   # profile khác
```

In ra trạng thái đăng nhập + danh sách tên tài khoản Zalo đang thấy (kèm ảnh
`screenshots/02a-account-search.png`). Copy đúng tên ở đây để điền vào `ZALO_ACCOUNT_MAP`.

## Báo qua Facebook khi khách không dùng Zalo 🆕

Mặc định mọi đơn báo qua **Zalo**. Với khách không có/không dùng Zalo, có thể **chỉ định báo qua
Facebook Messenger** thay vì Zalo — cùng một hệ, không phải thao tác riêng.

**Cấu hình tài khoản (gộp Zalo + Facebook):** Cài đặt → **Tài khoản**. Mỗi nhân viên hiển thị trên
1 dòng và gán được **cả tài khoản Zalo lẫn Facebook** (mỗi tài khoản 1 profile trình duyệt riêng).
Thêm tài khoản Facebook sẽ mở Chromium trên máy local-runner vào `facebook.com` để **đăng nhập tay
1 lần** (giống Xeko), session lưu ở `playwright-data/fb-<key>/`.

**Chỉ định khách/kênh báo FB:** Cài đặt → **Báo qua Facebook**:
- **Theo khách** — bảng **SĐT + link Facebook/Messenger** của từng khách. SĐT để khớp đơn Basso,
  link để bot **mở thẳng đúng hội thoại** (vì ô Search Messenger tìm theo *tên*, gõ SĐT không ra).
  Chấp nhận `facebook.com/<user>`, `m.me/<user>`, hoặc link `messages/t/…` (kể cả biến thể mã hoá
  đầu-cuối `messages/e2ee/t/…`).
- **Theo nhân viên/kênh** — bật cho NV nào thì *toàn bộ* đơn của NV đó báo qua Facebook (vẫn cần
  link FB của từng khách để gửi).

Khi gửi: hệ chọn **tài khoản Facebook của NV phụ trách** (không khớp NV thì dùng account FB "chung"
— account không gắn Staff ID), **mở thẳng link FB của khách** → gõ nội dung → **Enter để gửi**
(Messenger gửi bằng Enter, xuống dòng bằng Shift+Enter). Lưu vào Lịch sử báo như báo Zalo. Cấu hình
lưu server (SQLite `app_settings.fb_routing`); API: `GET/PUT /api/fb-routing { customers:[{phone,link}], staffIds }`.

> ⚠️ **Đang hoàn thiện:** selector **ô soạn tin** Messenger trong `local-runner/facebook.js`
> (`COMPOSE_BOX_SELECTORS`) đang dùng bộ đoán theo `aria-label` ("Message"/"Tin nhắn"…) — cần chạy
> thử thật để xác nhận. Việc mở link, chuẩn hoá URL, gõ nội dung + gửi bằng Enter đã ráp xong.

## Ráp API website thật (ĐÃ tích hợp Basso Partner API)

Chỉ cần điền `.env` là chạy thật:
```
BASSO_API_BASE_URL=https://api.basso.vn   # Basso cung cấp
BASSO_API_KEY=...                          # X-Partner-Api-Key
BASSO_EMAIL=...                            # tài khoản login
BASSO_PASS=...
AUTO_UPDATE_STATUS=true                     # gửi xong tự đánh dấu "Đã báo hàng" về web
```
Để trống `BASSO_API_BASE_URL` => tự chạy MOCK.

Đã cài sẵn trong [`server/bassoApi.js`](server/bassoApi.js):
- **Login + cache token**: `POST /partner/login` → `data.access_token` (tự login lại khi hết hạn / gặp 401).
- **List**: `GET /partner/getArrivedVnList` (filter `status`, `from`/`to` DD-MM-YYYY, `key`, `tab`=user_id NV, `page_size`).
- **Chi tiết SP (load lazy)**: `GET /partner/getArrivedVnItems?id=` (hoặc `customer_id`+`date_inventory`) — gọi khi mở rộng từng dòng để lấy đầy đủ danh sách sản phẩm đã về.
- **Update**: `POST /partner/updateArrivedVnRow` `{customer_id, date_inventory, status, note}` — tự gọi sau khi gửi Zalo thành công (nếu `AUTO_UPDATE_STATUS=true`).

Map trạng thái API → nhãn: `not_sent`=Chưa báo, `notified_arrival`=Đã báo hàng, `notified_ship`=Đã báo ship, `send_failed`=Gửi lỗi.

Shape đơn (1 dòng hàng về):
```
{ id, customerId, dateInventory, stt, warehouseDate, customerName, phone,
  noiDungBaoHang, noiDungBaoShip, statusCode, status, note, staff, userId }
```

### Chi tiết sản phẩm đã về (đầy đủ như web `basso/arrived_vn`)

Dashboard **load lazy** qua `GET /api/arrived-items?id=&customerId=&dateInventory=`
(server gọi tiếp `/partner/getArrivedVnItems`) khi bấm mở rộng 1 dòng. Mỗi sản phẩm
(`normalizeItem`) map từ field thô đã xác nhận từ response thật:

| Cột hiển thị | Field thô | Trường nội bộ |
|---|---|---|
| Tình trạng | `shipped_time` (null → "Chưa giao") | `shipStatusLabel`, `shippedDate` |
| Mã ĐH | `orderCode` | `orderCode` |
| Hình SP | `image` | `image` |
| Tên/link sp | `nameItem`, `linkItem` | `name`, `link` |
| Size/Màu | `variationsItem` (**chuỗi JSON** `[{name,value}]`) | `variations` |
| SL về / Đã về | `soLuongVe`, `tongsanphamDaVe`/`tongsanpham` | `quantity`, `arrivedQty`/`totalQty` |
| Cân nặng | `canNang` | `weight` |
| Phí VC | `phiShip` | `shipFee` |
| Giá sp | `price`, `currency_symbol` | `priceValue`, `currencySymbol` |
| Phụ thu | `term_fee` | `termFee` |
| Tổng giá (VND) | tính: `price × currency_rate + phiShip + term_fee` | `totalVnd` |

## Khi giao diện Salework thay đổi

Mọi selector tập trung trong [`local-runner/salework.js`](local-runner/salework.js). Chạy `npm run local:debug` để xem cửa sổ + ảnh chụp từng bước trong thư mục `screenshots/` để chỉnh selector.

## Mẫu tin nhắn

Sửa nội dung mặc định trong [`shared/messageTemplate.js`](shared/messageTemplate.js). Nếu đơn đã có sẵn "ND báo hàng" thì hệ thống ưu tiên dùng nguyên văn nội dung đó.

## Tự tạo mã QR chuyển khoản sau khi báo hàng 🆕🧪 (đang thử nghiệm)

Sau khi gửi xong tin báo hàng, nếu nội dung còn khoản cần thu, bot có thể tự mở modal **"Tạo mã
QR chuyển khoản"** của zalo.basso.vn (icon ⊞ trên thanh soạn tin), điền đúng **Số tiền** và chọn
đúng **Tài khoản nhận**, rồi bấm **Gửi QR** — khỏi phải thao tác tay.

**Mặc định TẮT** (`QR_PAYMENT_ENABLED=false`) — bật thật sự **chỉ sau khi** đã chạy thử trên máy
runner (`npm run local:debug`, có cửa sổ + ảnh chụp từng bước trong `screenshots/qr-*.png`) và xác
nhận đúng tài khoản/số tiền. Selector mở modal + 2 dropdown ("Nhóm khách", "Tài khoản nhận") trong
[`local-runner/salework.js`](local-runner/salework.js) (`sendQrPayment`) viết theo cấu trúc suy đoán
từ ảnh chụp, **chưa chạy thử trên giao diện thật** — cần kiểm tra lại trước khi bật, giống lưu ý
selector Facebook ở mục trên.

**Lấy số tiền từ nội dung báo hàng** (`shared/qrPayment.js`), nội dung chỉ dùng 1 trong 2 mẫu
(không trộn lẫn):
- `Còn lại: 331,003`
- `Công nợ hàng đã về VN: 2,651,135` (khác dòng "Công nợ hàng chưa về VN" ngay dưới — không gửi QR
  theo số đó)

**SĐT loại trừ — không gửi mã QR 🆕**: Cài đặt → **Chế độ** (nhóm "QR chuyển khoản") có ô nhập
danh sách SĐT loại trừ, cách nhau bằng dấu phẩy. Các số này KHÔNG được tự tạo mã QR chuyển khoản
dù QR chuyển khoản đang bật — tin báo hàng vẫn gửi bình thường, chỉ riêng bước tạo QR bị bỏ qua.
So khớp không phân biệt định dạng (có/không `+84`, `84`, `0` ở đầu). Lưu runtime qua
`PUT /api/qr-exclude-phones` (file `config/qr-exclude-phones.json`, ưu tiên hơn `QR_EXCLUDE_PHONES`
trong `.env`), hiệu lực ngay không cần restart — xem `local-runner/qrExcludePhonesStore.js`.

Chỉ tự gửi QR khi số tiền tìm được **lớn hơn 0 và dưới ngưỡng** (mặc định 5,000,000đ, đổi qua
`QR_PAYMENT_MAX_AMOUNT`). Không tìm thấy số tiền, số tiền = 0, hoặc từ ngưỡng trở lên → bỏ qua
bước QR (tin báo hàng vẫn gửi bình thường).

**Lấy "Nhóm khách"**: ưu tiên dùng THẲNG field Basso API trả về cho từng đơn (`customer_group_name`
→ `customerGroup` trong `bassoApi.normalizeOrder`, vd "Khách Lẻ"/"CTV"/"Sỉ vừa" — xác nhận qua
`/api/basso/debug-list`), truyền xuống runner qua `nhomKhach`. Chỉ khi field này trống mới đọc lại
DOM dropdown "Nhóm khách" trên modal (bot chỉ ĐỌC, không tự chọn) làm phương án dự phòng.

**Chọn đúng Tài khoản nhận**: mỗi (tài khoản Zalo đang gửi + Nhóm khách ở trên) tra ra 1 tài khoản
ngân hàng khác nhau, khai báo qua `.env`:

```
QR_PAYMENT_ENABLED=true
QR_PAYMENT_MAX_AMOUNT=5000000
QR_PAYMENT_BANK_MAP={"Zalo Linh":{"Sỉ vừa":"MB - NL - 311199011"}}
```

Không khớp được mapping (tài khoản Zalo hoặc Nhóm khách chưa khai báo) → bỏ qua, log
`KHONG_CO_MAPPING_NGAN_HANG`, không gửi QR sai. Trước khi bấm "Gửi QR", bot **đọc lại** giá trị đã
chọn ở "Tài khoản nhận" và đã điền ở "Số tiền" để so khớp — sai thì huỷ (`QR_SAI_TAI_KHOAN_NGAN_HANG`),
không gửi liều. Lỗi ở bước QR không làm hỏng tin báo hàng đã gửi thành công trước đó.

Kiểm tra offline (không cần trình duyệt): `node --test scripts/test-qr-payment.js`.

## API tóm tắt

| Method | Path | Mô tả |
|---|---|---|
| GET | `/api/orders?status=&staff=&q=&from=&to=&page=&pageSize=` | Danh sách hàng về (phân trang server-side; trả `total`,`page`) |
| GET | `/api/order-counts?staff=&q=&from=&to=` | Số đếm thật theo 4 thẻ trạng thái + danh sách NV |
| GET | `/api/arrived-items?id=&customerId=&dateInventory=` | Chi tiết SP đã về 1 dòng (load lazy) |
| GET | `/api/order-content?customerId=&dateInventory=&phone=` | Lấy RIÊNG ND báo hàng/ship của 1 đơn (fresh, khi danh sách chưa có) |
| POST | `/api/notify` `{orders[]\|orderIds[], profile?, account?, messageOverride?}` | Báo hàng (danh sách đơn) |
| POST | `/api/notify-all` `{from?,to?,staff?,q?,kind?}` | Báo hàng loạt: kéo HẾT đơn "Chưa báo" qua mọi trang rồi gửi (bỏ qua đơn Delay/đã báo) |
| GET | `/api/auto-notify` | Trạng thái tự động báo hàng |
| POST | `/api/auto-notify/toggle` `{enabled}` | Bật/tắt tự động báo hàng (runtime) |
| POST | `/api/auto-notify/ship-toggle` `{enabled}` | Bật/tắt tự động báo ship (công tắc riêng, runtime) |
| POST | `/api/auto-notify/run` | Quét + gửi ngay 1 lượt (báo hàng) |
| POST | `/api/auto-notify/run-ship` | Quét + gửi ngay 1 lượt BÁO SHIP (đơn đã có ND báo ship) |
| GET | `/api/auto-notify/ship-debug` | CHẨN ĐOÁN: liệt kê từng đơn "Đã báo hàng" + lý do gửi/bỏ qua báo ship |
| POST | `/api/webhook/arrived` | Webhook: có hàng về → gửi ngay (header `x-webhook-secret`) |
| POST | `/api/webhook/ship` | Webhook: có ND báo ship → gửi tin ship ngay (header `x-webhook-secret`) |
| GET | `/api/reports?status=&q=&limit=` | Lịch sử + thống kê |
| POST | `/api/register-local` `{url, apiKey}` | Runner tự khai báo URL (Xeko pattern) — server lưu trong RAM + dùng forward |
| GET | `/api/health` | Trạng thái server + local-runner + auto-notify |
| GET/POST | `/api/accounts` | Liệt kê / thêm tài khoản Zalo (forward xuống runner) |
| PUT | `/api/accounts/:key` | Sửa account (tên, saleworkName, staffId, autoEnabled, proxy…) |
| POST | `/api/accounts/:key/login` · `/check` | Mở lại Chromium đăng nhập · kiểm tra còn đăng nhập |
| DELETE | `/api/accounts/zalo/:key` | Xoá account (kèm session) |

Quản lý tài khoản Zalo trên **dashboard** (tab *Cài đặt → Tài khoản Zalo*): server cloud chỉ **forward** xuống local-runner (runner mới là nơi lưu account + mở Chromium).

Local-runner (bảo vệ bằng header `x-api-key`):

| Method | Path | Mô tả |
|---|---|---|
| POST | `/api/zalo/send` `{profile, account?, keyword, name?, message, strictMatch?, imagePaths?}` | Gửi báo hàng (trả `jobId`) |
| GET | `/api/job/:id` | Trạng thái job gửi |
| GET | `/api/accounts` | Liệt kê tài khoản + `loggedIn` + `connection` |
| POST | `/api/accounts` `{type:'zalo', key, name, saleworkName, phone?, staffId?, brand?, autoEnabled?, proxy?}` | Thêm account → mở Chromium đăng nhập + chọn tài khoản (`brand` = prefix mã đơn để chia đơn theo brand) |
| PUT | `/api/accounts/:key` | Sửa account |
| POST | `/api/accounts/:key/login` | Mở lại Chromium đăng nhập lại |
| POST | `/api/accounts/:key/check` | Kiểm tra profile còn đăng nhập (mở browser) |
| GET | `/api/accounts/:key/history` | Lịch sử đăng nhập của profile |
| DELETE | `/api/accounts/zalo/:key` (`?keepProfile=1` để giữ session) | Xoá account (kèm thư mục session) |
| GET | `/api/profile/:name` | Kiểm tra profile đã có session chưa |
| GET | `/health` | Trạng thái runner |

### Mô hình tài khoản (Hướng B — giống Xeko)

Mỗi tài khoản Zalo = **1 profile trình duyệt riêng** (`playwright-data/salework-<key>`). Khi gửi, luồng tự động **chọn account theo NV phụ trách đơn**: `accountResolver` khớp `order.userId/staff` → account trong store → gửi bằng `profile=key` + chọn đúng `saleworkName` (có read-back verify, sai thì huỷ để khỏi gửi nhầm).

- `key` = mã profile; `saleworkName` = tên account trong dropdown `zalo.basso.vn`.
- `staffId`/`name` để khớp đơn → account; `autoEnabled` tắt thì luồng tự động bỏ qua đơn của NV đó (để báo tay).
- Fallback khi store rỗng/không khớp: `ZALO_ACCOUNT_MAP` (env, legacy) → `AUTO_NOTIFY_PROFILE`/`AUTO_NOTIFY_ACCOUNT`.
- `proxy` lưu để tương thích Xeko nhưng **chưa áp dụng** — mi chạy trên máy nhân viên (IP thật).

### Nhiều Zalo cho 1 nhân viên — chia theo brand (prefix mã đơn) 🆕

Một NV có thể phụ trách **nhiều brand**, mỗi brand 1 Zalo. Khai báo cột **`brand`** cho từng account =
**prefix mã đơn** (vd `BS`, `SU`, `CO`). Khi 1 NV có nhiều account, resolver:

1. Gom **tất cả** account của NV (theo `staffId`, không có thì theo tên).
2. NV chỉ 1 account **không gắn brand** → dùng luôn (không tra API — nhận mọi brand, hành vi cũ).
3. NV có account gắn brand → đọc 1 mã đơn (`getArrivedVnItems`, có cache) rồi chọn account có
   `brand` khớp **prefix** mã đơn (vì mỗi dòng hàng về chỉ thuộc 1 brand). Ví dụ đơn `SU04062403`
   của Linh Thảo → gửi bằng đúng Zalo brand `SU` của Linh Thảo.
4. **Không khớp brand nào (HƯỚNG A)**: nếu NV có 1 account **để trống brand** thì dùng làm "chung"
   (catch-all); không thì **BỎ QUA** đơn — luồng tự động không gửi (không trừ lượt) để NV báo tay,
   luồng tay ghi 1 dòng `failed` "Chưa có tài khoản Zalo cho brand X" trong Lịch sử báo. Tránh gửi
   nhầm brand khi không có người soát.

> Cấu hình trên **dashboard**: *Cài đặt → Tài khoản Zalo* → cột **Brand** trong form thêm/sửa.
> Để trống brand = account nhận mọi đơn của NV đó (giữ nguyên cách dùng cũ). Prefix so khớp
> không phân biệt hoa/thường; chỉ tra thêm API khi NV thực sự có ≥2 account gắn brand.

## Tự đăng ký URL runner lên cloud (Xeko pattern) 🆕

Thay vì hardcode `PLAYWRIGHT_LOCAL_URL` ở server, chạy launcher `start.js` trên máy có
Chrome — nó spawn local-runner rồi **tự POST URL của runner lên cloud** (`REMOTE_BOT_URL`)
qua `/api/register-local`, lặp lại **heartbeat mỗi 30s** (vì cloud lưu URL trong RAM, cứ
restart là mất). Đổi IP/tunnel không cần sửa `.env` của server.

```powershell
# .env trên máy runner:
REMOTE_BOT_URL=https://ai.basso.vn/b/<bot-id>   # URL bot trên cloud
API_KEY=...                                      # giống hệt server
PLAYWRIGHT_PUBLIC_URL=https://abcd.ngrok-free.app  # (tùy chọn) URL tunnel để khai báo

npm run runner      # = node start.js  (spawn runner + heartbeat đăng ký)
```

Server ưu tiên URL đã đăng ký (còn "tươi" trong ~90s); hết hạn thì fallback
`PLAYWRIGHT_LOCAL_URL`. Xem trạng thái ở `GET /api/health` → `localRunner.registered`.

> Giữ launcher sống bền: dùng PM2 (có sẵn [`ecosystem.config.js`](ecosystem.config.js)).
> File cấu hình đã đặt `max_memory_restart` (Chrome rò rỉ RAM) + chính sách restart chống
> crash-loop. **Không** ép `HEADLESS` — để `.env` tự quyết (Zalo chạy hiện cửa sổ).
>
> ```powershell
> pm2 start ecosystem.config.js --only mi-runner   # runner trên máy Windows có Chrome
> pm2 save                                          # lưu danh sách tiến trình
> ```
>
> **Auto-start khi đăng nhập (Windows):** máy này đã cài sẵn [`pm2-windows-startup`]
> (https://www.npmjs.com/package/pm2-windows-startup) — có HKCU Run key gọi `pm2 resurrect`
> mỗi lần user đăng nhập (giống Xeko, dùng chung cơ chế). Vì `pm2 resurrect` khôi phục **toàn
> bộ** tiến trình đã `pm2 save`, nên sau khi chạy 2 lệnh trên là `mi` **tự bật cùng Xeko**
> mỗi lần đăng nhập — KHÔNG cần cài hay cấu hình thêm.
>
> Lưu ý: cơ chế này chạy trong **phiên đăng nhập của user** (có desktop) nên Chrome hiện cửa
> sổ vẽ được. Để tự bật sau khi reboot mà không cần ai bấm, máy cần bật **auto-login**. Đừng
> chạy PM2 dưới dạng Windows Service nền (Session 0) — sẽ không có màn hình cho Chrome headed.

## Deploy lên ai.basso.vn 🚀

Xem hướng dẫn từng bước + settings đầy đủ ở **[docs/DEPLOY-AI-BASSO.md](docs/DEPLOY-AI-BASSO.md)**
(deploy `server/` lên bot ai.basso.vn, chạy `start.js` trên máy có Chrome, thêm tài khoản Zalo,
test an toàn rồi go-live).

## Vận hành & bảo mật ⚙️

- **SQLite tự chọn driver**: Node ≥ 22.5 dùng `node:sqlite` (built-in, khỏi compile); Node cũ
  hơn tự fallback `better-sqlite3` (đã khai báo `optionalDependencies`). Không cần sửa code.
- **Giữ bền dữ liệu (QUAN TRỌNG)**: SQLite chứa **Lịch sử báo** + **khóa chống gửi trùng**.
  Container cloud là *ephemeral* — trỏ DB vào ổ bền bằng `DATA_DIR=/data` (db = `/data/doraemi.sqlite`)
  hoặc `DB_PATH=/đường/dẫn/doraemi.sqlite`; hoặc map volume bền vào `./data`. Không bền → restart
  mất khóa chống trùng → bot **nhắn lại trùng** cho khách. (Session Zalo nằm ở máy runner, không ở cloud.)
- **Đăng nhập do gateway ai.basso.vn lo** (mỗi nhân viên 1 tài khoản, đứng trước app). App này
  **không tự xác thực** — chỉ chạy phía sau gateway. Hệ quả & cấu hình:
  - **Audit "ai gửi tin"**: app ghi cột `sent_by` vào Lịch sử báo. `bot` = luồng tự động; còn
    lại là danh tính nhân viên do gateway **forward qua header** (đặt `AUTH_USER_HEADER`, mặc
    định dò `x-user-email`, `x-forwarded-email`, ...). Không có header → để trống ("—").
  - **Siết CORS** (tùy chọn): đặt `CORS_ORIGIN=https://ai.basso.vn` để chỉ nhận request từ
    gateway. Để trống = mở mọi origin (chấp nhận được khi gateway là lối vào duy nhất).
- **Siết cho production (tuỳ chọn, không phá dev)** — bật bằng biến môi trường:
  - `REQUIRE_API_KEY=true` (tự bật khi `NODE_ENV=production`): bắt buộc có `API_KEY`, thiếu là
    **dừng hẳn** (fail-closed) thay vì chạy hớ. Cả server lẫn local-runner.
  - `GATEWAY_SECRET=...`: mọi `/api/*` (trừ `health`/`register-local`/`webhook`) phải kèm header
    `X-Gateway-Secret` khớp → chặn gọi thẳng app bỏ qua gateway + giả mạo danh tính. Cấu hình
    gateway gắn header này khi forward. Để trống = bỏ qua (như cũ).
  - `REGISTER_ALLOWED_HOSTS=*.trycloudflare.com,localhost`: chỉ cho `register-local` đăng ký URL
    thuộc host này (giảm SSRF). Để trống = cho tất cả. URL không phải `http/https` luôn bị từ chối.
  - Secret (`API_KEY`/`GATEWAY_SECRET`/webhook) được so khớp **constant-time** (chống dò timing).
- **Nhớ tắt `TEST_MODE`** (`.env`) khi chạy thật — bật thì chỉ gửi tới `TEST_PHONES`, mọi số
  khác bị chặn. TEST_MODE chỉ khớp khách theo **SĐT whitelist** (không khớp theo tên).

## Hướng nâng cấp tương lai (khi nào cần)

Pattern Xeko (runner tự đăng ký URL + heartbeat) là lựa chọn **đủ tốt cho quy mô hiện tại**:
1 shop, báo hàng không cần realtime, đã chạy thật ở Xeko. Giữ nguyên cho gọn. Các đánh đổi
đã biết và **cách nâng cấp** nếu sau này thấy phiền:

| Hạn chế hiện tại | Khi nào thành vấn đề | Hướng nâng cấp |
|---|---|---|
| URL runner lưu **trong RAM** cloud → có cửa sổ "mù" ~30s sau khi cloud restart | Khi cần gửi gần như tức thời, không chịu được trễ | Lưu URL vào store bền (file/SQLite/Redis) thay vì RAM |
| Nhánh **tự dò IP public** (`http://ip:port`) mong manh, không TLS, phải mở cổng | Khi không muốn duy trì tunnel | **WebSocket runner→cloud**: runner mở kết nối thường trực lên cloud, cloud đẩy lệnh ngược qua đó. Bỏ hẳn inbound/port, xuyên NAT sạch, không còn cửa sổ mù |
| Mô hình **push** (cloud gọi vào runner) phụ thuộc tunnel + bảo mật `API_KEY` | Khi muốn loại bỏ inbound hoàn toàn | **Job-pull**: runner tự kéo job từ cloud (polling/long-poll). Không cần inbound, đổi lại thêm độ trễ |
| Chỉ giữ **1 URL** (last-writer-wins) | Khi chạy nhiều runner song song | Đăng ký theo `runnerId`, server chọn runner theo profile/tải |
| `start.js` **không tự restart** runner | Máy online 24/7 | pm2/NSSM bọc ngoài (đã nêu trên) |

> 👉 Nâng cấp **đáng giá nhất** nếu thấy việc duy trì tunnel/port phiền: chuyển sang
> **WebSocket runner→cloud**. Khi đó khỏi cần `PLAYWRIGHT_PUBLIC_URL`, `/api/register-local`
> và cả tunnel — runner chủ động giữ 1 kết nối lên cloud là đủ.

### Giữ phiên Zalo cho khách tiếp theo

Cửa sổ đăng nhập thủ công có thể giữ mở. Các lượt báo hàng/báo ship quản lý browser theo từng nhân viên như mô tả bên dưới.



### Hàng đợi theo tài khoản và retry an toàn

Báo hàng/báo ship tay, tự động và Quản lý giao hàng dùng chung khóa gửi. Đơn của nhân viên chính/phụ có chung profile dùng cùng browser. Chỉ một browser do runner quản lý được mở: gửi hết hàng chờ X, đóng X rồi mới mở Y; session đăng nhập vẫn lưu trên đĩa. Kiểm tra đăng nhập thủ công cũng dùng khóa browser chung; không có keepalive nền.

Không tìm thấy hội thoại: chuyển đơn sang hàng chờ tài khoản dự phòng do resolver cho phép. Thử hết đơn còn lại của X trước khi chuyển Y; không thử tài khoản ngoài danh sách được gán. Các lần đã thử được ghi nhớ trong lượt, chỉ tạo một report và chốt một kết quả cho mỗi đơn. Lỗi đăng nhập hoặc browser không phục hồi được dừng tài khoản đó trong lượt, các tài khoản khác vẫn tiếp tục.

Lỗi timeout/mạng/browser đóng trong giai đoạn chuẩn bị được thử lại tối đa một lần. Từ lúc bắt đầu thao tác gửi, lỗi không rõ kết quả chuyển thành **Cần kiểm tra**: không đổi tài khoản, không tự gửi lại. Mất phản hồi khi giao job hoặc hết thời gian poll cũng được xử lý như vậy. Cờ chặn được lưu bền cho riêng đơn và loại báo; không đánh dấu thành công hay cập nhật Basso khi chưa xác nhận.

Sau khi kiểm tra hội thoại thực tế, Admin vào **Cài đặt → Log**, lọc **Cần kiểm tra — chặn gửi lại**, rồi chọn **Đã gửi** hoặc **Chưa gửi — gỡ chặn** tại đúng lượt báo. Hộp xác nhận nhắc kiểm tra hội thoại trước khi lưu; hai nút bị khóa trong lúc xử lý để tránh bấm lặp. API tương ứng: `POST /api/reports/:id/resolve-uncertain`, body `{"decision":"sent"}` hoặc `{"decision":"not_sent"}`. Thao tác này không gửi tin; `sent` ghi nhận đã gửi, `not_sent` gỡ chặn để gửi lại từ luồng thông thường (kể cả lượt tự động kế tiếp). Việc xác nhận không tự đồng bộ trạng thái Basso. Các nút retry thông thường không tự gỡ chặn.

Cần cập nhật và khởi động lại **cả server và local-runner** (endpoint mới `POST /api/browser/close`). Luồng mới chủ động đóng browser dù cấu hình cũ là `CLOSE_AFTER_SEND=false`. Phạm vi giới hạn là browser do runner quản lý, không đóng Chrome cá nhân hoặc tiến trình CLI đăng nhập độc lập.

Sau khi cập nhật thay đổi này, khởi động lại local-runner để bỏ timer của phiên chạy cũ. Tự đăng nhập khi gửi vẫn yêu cầu credential đã lưu; OTP/captcha cần xử lý thủ công.

Luồng Zalo báo hàng/báo ship chờ giao diện theo từng bước: form đăng nhập hoặc thanh chat, trạng thái chọn tài khoản/bộ lọc, kết quả tìm kiếm, ô soạn tin có thể nhập và nút Gửi được bật. Điều kiện phải ổn định 1 giây; mỗi bước chờ tối đa 30 giây (không phải ngủ cố định 30 giây). Kết quả tìm kiếm chậm được chờ tối đa 30 giây thay vì 3 giây. Mất phần tử hội thoại thì dừng, không click theo tọa độ cũ. Sau khi bấm Gửi một lần, chờ xác nhận tin tối đa 30 giây; chưa rõ kết quả được ghi lỗi và thử lại theo giới hạn retry, không cần xác nhận trong Log. Không dùng `networkidle` vì chat có kết nối liên tục. Đây là chờ trạng thái UI, không bảo đảm xử lý được lỗi dữ liệu, OTP hay mọi lỗi từ Basso. Cập nhật và khởi động lại local-runner để áp dụng.

### Báo ship chạy song song với báo hàng

Khi chạy có cửa sổ (`HEADLESS=false`), browser mở phóng to và vùng trang tự co theo kích thước cửa sổ thực tế, kể cả khi đổi kích thước Remote Desktop. Không ép viewport 1366 × 850 làm cắt phần bên phải hoặc ô nhập chat phía dưới. Chế độ headless vẫn giữ kích thước 1366 × 850. Sau khi cập nhật cần khởi động lại local-runner để tạo cửa sổ với cấu hình mới.

Báo ship Zalo dùng hàng đợi và browser Chromium riêng, nên có thể bắt đầu trong lúc báo hàng đang gửi hoặc chờ delay. Các tin cùng loại vẫn chạy tuần tự; delay giữa các khách của từng loại vẫn được giữ. Browser báo ship Zalo lấy trạng thái đăng nhập của tài khoản, giữ nguyên proxy và không dùng chung thư mục profile Chromium đang mở. Đóng browser báo ship Zalo không đóng browser báo hàng.

Báo ship Facebook dùng đúng profile `fb-<key>` đã đăng nhập, tái sử dụng cửa sổ Facebook đang mở thay vì tạo browser từ bản sao phiên. Facebook dùng chung khóa browser với đăng nhập/báo hàng để không điều hướng hoặc đóng cửa sổ khi thao tác khác đang chạy. Trước khi nhập nội dung, runner chờ ô chat hiển thị và cho phép soạn tin; nếu ô chat biến mất hoặc chưa sẵn sàng thì báo lỗi. Kiểm tra offline phần này: `node --test scripts/test-facebook-browser.js`.

Cần cập nhật và khởi động lại cả server lẫn local-runner để dùng cơ chế này. Kiểm tra offline: `node --test scripts/test-account-queue.js scripts/test-shipping-lane.js` và `node scripts/test-browser-reuse.js`.

### Log lỗi không cần xác nhận

Lỗi chưa rõ kết quả gửi được ghi `failed`, không tạo khóa chờ Admin. Các lượt tự động thử lại theo giới hạn hiện có; khi hết lượt thử, cảnh báo qua Zalo tới SĐT nhận nhắc đã cấu hình. Log chỉ hiển thị lỗi. Báo cáo `needs_check` cũ được chuyển sang `failed` khi server khởi động; khóa cũ không còn chặn gửi. Không đánh dấu đã gửi khi chưa có kết quả thành công. Nếu tin đã tới khách nhưng phản hồi bị mất, thử lại có thể gửi trùng. Khởi động lại server sau khi cập nhật.

### Báo ship Facebook cho chủ đơn

Khi báo ship qua Facebook từ Quản lý giao hàng, bot tra các mã đơn trong vận đơn về Hàng về VN để tìm khách đặt hàng, rồi lấy link Facebook trong Danh bạ theo SĐT khách đó. Người nhận trên vận đơn có thể là khách của khách; link Facebook của người nhận không được ưu tiên hơn chủ đơn đã tra được. Nội dung ship giữ nguyên, tài khoản gửi được chọn lại theo danh bạ chủ đơn và cấu hình NV (giữ account chọn tay), log và đồng bộ Đã báo ship ghi theo chủ đơn. Nếu lỗi tra cứu, không tìm thấy chủ đơn từ các mã đã có, nhiều chủ đơn khác nhau hoặc thiếu link Facebook của chủ đơn, lượt gửi báo lỗi. Vận đơn không có mã đơn vẫn dùng thông tin người nhận như trước. Áp dụng cho cả gửi tay và tự động đi qua nhánh Facebook; fallback Zalo sang Facebook vẫn giữ nguyên.
