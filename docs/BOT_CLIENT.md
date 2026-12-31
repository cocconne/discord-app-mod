# Distra Bot Client (iOS)

Tích hợp đăng nhập **Discord Bot Token** trực tiếp vào **Distra-iOS** (tương tự [DiscordBotClient](https://github.com/aiko-chan-ai/DiscordBotClient) trên máy tính), hoạt động song song và **không xung đột** với chế độ tài khoản User thông thường (Email/Mật khẩu) cũng như toàn bộ ~100 plugin Vendetta / Bunny / Enmity có sẵn của Distra.

---

## Tính năng chính

1. **Đăng nhập Bot Token & Account Switcher (User ↔ Bot)**
   - Nút **Bot Token** xuất hiện ngay góc trên màn hình Login khi chưa đăng nhập, hoặc truy cập bất kỳ lúc nào tại **Settings > Distra > Bot Client**.
   - Tự động lưu lại phiên tài khoản cá nhân (User) hiện tại trước khi chuyển sang Bot để bạn quay về tài khoản chính chỉ với **1 chạm**.
   - Khi quay lại tài khoản User thường, toàn bộ hook Bot tự động tắt (`no-op`), ứng dụng chạy như Discord/Distra nguyên bản.

2. **Tương thích tầng mạng & Gateway trên iOS (Hermes + Native Objective-C)**
   - **REST Proxy (`src/botclient/network.ts` + `tweak/Sources/DSTBotClient.m`)**: Tự động gắn `Authorization: Bot <token>`, `User-Agent: DiscordBot (...)`, loại bỏ `Cookie`/`Origin`/`Referer` theo đúng chuẩn Discord Bot API, và bọc cả `NSURLSession` native của iOS.
   - **Giả lập các Endpoint User-only (`code: 20001`)**: Tổng hợp `/users/:id/profile` (mở trang hồ sơ người dùng trên điện thoại), lưu trữ `/users/@me/settings-proto/1` & `/2` riêng cho từng Bot, chuyển đổi `/channels/:id/threads/search` (kênh Forum & Thread), `/messages/search`, `/auth/logout`, `/auth/sessions`, `/quests`, `/science`, `/relationships`...
   - **Gateway WebSocket (`src/botclient/gateway.ts`)**:
     - Tự động đọc `ApplicationFlags` từ `/applications/@me` để tính toán chính xác **Privileged Intents** (`MessageContent`, `GuildMembers`, `GuildPresences`) và tổng số **Shard**.
     - Tự động tắt `NativeFastConnectModule` khi khởi động lạnh (cold-boot) vào phiên Bot để gửi Opcode 2 `IDENTIFY` đầy đủ `intents` & `shard`.
     - Chuyển QoS Heartbeat về `null` (tránh lỗi đóng kết nối `4002`), lọc bỏ các Opcode chỉ dành cho User (`13`, `14`, `18..22`...), tự động hạ cấp Intents và kết nối lại nếu gặp lỗi `4014 (Disallowed intent)`.
     - Bù đầy đủ cấu trúc dữ liệu `READY` và vô hiệu hóa cơ chế tự động `LOGOUT` khi `user.bot === true` trên Hermes bytecode.

3. **Quản lý Tin nhắn riêng (Direct Messages) cho Bot**
   - Mở DM với bất kỳ người dùng nào bằng **User ID** trong **Settings > Distra > Bot Client**, qua lệnh `/dm <user_id>`, hoặc bấm menu **`...` > Open Bot DM** ngay trên trang hồ sơ người dùng.
   - Tự động lưu danh sách kênh DM của từng Bot qua các lần khởi động lại app và tự động nạp kênh mới khi có người nhắn tin DM tới Bot.

4. **Công cụ dành riêng cho Bot (Tự động ẩn khi ở chế độ User)**
   - **Rich Embed & Discohook JSON Builder**: Nút cây bút trên thanh Chat Bar (hoặc lệnh `/embed`) cho phép tạo tin nhắn kèm Embed trực quan hoặc dán JSON chuẩn Discohook.
   - **Chỉnh sửa tin nhắn/Embed của Bot**: Nhấn giữ vào tin nhắn do chính Bot gửi -> chọn **Edit Bot Message / Embed**.
   - **Application Emojis**: Xem và sao chép danh sách Emoji riêng của Bot (`<:name:id>`) trong trang **Bot Client** hoặc qua lệnh `/appemojis`.
   - **Xóa nhanh tin nhắn (`/purge <2-100>`)**: Xóa hàng loạt tin nhắn dưới 14 ngày bằng Bot API `bulk-delete`.

---

## Chuẩn bị Bot trong Discord Developer Portal

1. Truy cập **Discord Developer Portal > Applications > Chọn Bot của bạn > tab Bot**.
2. Tại mục **Privileged Gateway Intents**, bật:
   - **Message Content Intent** *(Khuyến nghị bật để Bot đọc được nội dung tin nhắn của người khác)*
   - **Server Members Intent** & **Presence Intent** *(Tùy chọn)*
3. Sao chép **Bot Token** (bấm *Reset Token* nếu chưa lưu).

---

## Cách Build File `.ipa` để Sideload (TrollStore / SideStore / AltStore / Feather / ESign)

Vì quá trình biên dịch tweak Objective-C (`Distra.dylib`) yêu cầu macOS SDK + Theos, cách nhanh và chuẩn nhất khi dùng Windows là sử dụng **GitHub Actions** có sẵn trong `.github/workflows/build.yml`:

1. Đẩy mã nguồn thư mục này lên một repository GitHub của bạn (có thể để Private hoặc Public).
2. Vào tab **Actions** trên GitHub -> chọn workflow **Build** -> bấm **Run workflow**:
   - **`ipa_url`**: Dán link tải trực tiếp (direct download link) tới file **Discord IPA đã giải mã (decrypted)** (ví dụ bản Discord iOS 348.x / 354.x).
   - **`bundle_id`** *(tùy chọn)*: Nhập ví dụ `dev.distra.botclient` nếu muốn cài đặt song song cùng app Discord gốc trên máy.
   - **`app_name`** *(tùy chọn)*: Nhập ví dụ `Distra Bot` để đặt tên hiển thị riêng trên màn hình chính.
3. Sau khi workflow chạy xong (~3-4 phút), tải artifact **`distra-ipa`** (`Distra.ipa`) về và cài qua **SideStore / AltStore / TrollStore / Feather / ESign**.
   - *Cách khác (không cần truyền `ipa_url`)*: Workflow tự động xuất **`Distra.dylib`** và file **`.deb`** trong artifact `distra-tweak`; bạn có thể dùng **ESign / Feather / Cyan / Sideloadly** chèn trực tiếp `Distra.dylib` (hoặc `.deb`) vào bất kỳ file Discord `.ipa` decrypted nào sẵn có trên điện thoại/máy tính!

### Chạy thử nhanh ngay từ Windows (nếu máy iOS đã cài sẵn Distra)

Nếu trên iPhone/iPad của bạn đã cài sẵn bản Distra trước đó, bạn có thể nạp ngay bản JS mới từ máy tính Windows trong cùng mạng Wi-Fi:

```powershell
npx pnpm@10.0.0 build
npx pnpm@10.0.0 serve
```

Trên iPhone, vào **Settings > Distra > bật Developer settings**, mở mục **Developer > bật Load from custom URL**, nhập địa chỉ `http://<IP-LAN-máy-tính>:4040/distra.js` rồi bấm **Reload Discord**. *(Lưu ý: cách nạp URL chỉ nạp phần JS; để có thêm lớp bảo vệ `NSURLSession` native Objective-C khi khởi động lạnh, hãy cài bản `.ipa`/`.dylib` đã build).*
