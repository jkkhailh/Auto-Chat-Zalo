# Zalo AI Auto-Chat

Bot tự động trả lời tin nhắn trên **Zalo Web** bằng AI, dùng API [AI Hay](https://ai-hay.vn) và/hoặc [Google AI Studio](https://aistudio.google.com) (Gemini). Bot điều khiển Google Chrome qua Puppeteer và có trang quản lý (dashboard) chạy trên máy của bạn.

> ⚠️ **Lưu ý:** Tự động hóa tài khoản có thể vi phạm điều khoản sử dụng của Zalo, và tài khoản có nguy cơ bị hạn chế hoặc khóa. Hãy dùng có trách nhiệm, tự chịu rủi ro, và nên báo cho người nhận biết họ đang trò chuyện với bot.

## Tính năng

- **Trả lời theo ngữ cảnh:** bot đọc các tin nhắn gần nhất (cấu hình được số lượng) và phân biệt chat nhóm với chat 1-1, nên trả lời đúng người, đúng chuyện.
- **Đọc ảnh:** bot gửi ảnh trong tin nhắn cho AI xem nếu model có hỗ trợ vision. Sticker, file, video, tin thoại và cuộc gọi được đưa vào ngữ cảnh dưới dạng nhãn mô tả.
- **Chỉ trả lời khi chắc chắn:** AI tự bỏ qua câu hỏi về thông tin nó không biết (lương, lịch, tiền…), việc cần bạn quyết định, chuyện nhạy cảm, hoặc tin không nhắn cho bạn trong nhóm. Những hội thoại này được gắn nhãn **"Cần bạn trả lời"**.
- **Gọi bot bằng cú pháp (`@bot`, `/bot`):** tùy chọn chỉ trả lời khi bạn bè gọi đúng cú pháp (cài chung hoặc riêng từng hội thoại). Tin không gọi bot bị bỏ qua mà không gọi AI nên không tốn phí.
- **Chính bạn gọi bot:** bạn gõ `@bot …` (trên máy tính hay điện thoại) thì bot trả lời yêu cầu của bạn ngay trong cuộc trò chuyện, ví dụ tóm tắt, tính tiền, dịch.
- **Model dự phòng:** bot tự chuyển sang model khác khi model chính bị lỗi 502/503.
- **An toàn khi gửi:**
  - Kiểm tra đúng cửa sổ chat trước khi gõ và trước khi gửi.
  - Không xóa nội dung bạn đang soạn dở.
  - Giới hạn số tin trả lời mỗi phút.
  - Không trả lời lại tin cũ sau khi khởi động lại.
- **Dashboard:** bật/tắt bot cho từng hội thoại, chọn nhà cung cấp và model, chỉnh prompt, xem log, thử AI. API key và cài đặt bảo mật nằm trong menu **👤 Tài khoản**.
- **Truy cập trong mạng nội bộ (tùy chọn):** mở dashboard từ điện thoại hoặc máy khác cùng Wi-Fi, có đăng nhập bằng mật khẩu.

## Yêu cầu

- **Node.js 18** trở lên
- **Google Chrome** đã cài trên máy
- **API key AI Hay** và/hoặc **API key Google AI Studio** (lấy miễn phí tại https://aistudio.google.com/apikey)
- Windows, macOS hoặc Linux có giao diện đồ họa (bot mở cửa sổ Chrome thật để bạn đăng nhập Zalo)

## Cài đặt

```bash
git clone https://github.com/jkkhailh/Auto-Chat-Zalo.git
cd Auto-Chat-Zalo
npm install
```

Tạo file `.env` từ file mẫu rồi điền API key:

```bash
cp .env.example .env        # Windows: copy .env.example .env
```

```env
AIHAY_API_KEY=khoa_api_cua_ban
AIHAY_BASE_URL=https://api.ai-hay.vn/v1/gateway
GOOGLE_API_KEY=khoa_google_ai_studio   # tùy chọn
PORT=3456
```

Có thể chỉ dùng một trong hai nhà cung cấp. Cả hai key cũng nhập được trên dashboard: menu **👤 Tài khoản → API Key**.

(Tùy chọn) Nếu muốn bật bước kiểm tra chặn commit thông tin bảo mật:

```bash
git config core.hooksPath .githooks
```

## Sử dụng

1. Khởi động bot:
   ```bash
   npm start
   ```
2. Mở dashboard tại **http://localhost:3456**.
3. Bấm **Mở Zalo Web**. Lần đầu tiên, quét mã QR để đăng nhập Zalo trong cửa sổ Chrome vừa mở. Phiên đăng nhập được lưu trong `user_data_chrome/`, nên các lần sau không cần quét lại.
4. Bấm **Quét hội thoại** để lấy danh sách, hoặc dùng **+ Thêm** để nhập tên. **Bật** những hội thoại bạn muốn bot trả lời.
5. Trong **Cấu hình AI**: bước 1 chọn nhà cung cấp (AI Hay hoặc Google AI Studio), bước 2 chọn model. Chỉnh prompt nếu cần, bấm **Lưu cấu hình**, rồi bật công tắc **Auto-Chat**.

Để dừng, tắt Auto-Chat, bấm **Dừng**, hoặc nhấn `Ctrl+C` trong cửa sổ terminal.

### Gợi ý chọn model

| Model | Ưu điểm | Hạn chế |
|---|---|---|
| `google/gemini-3.1-flash-lite` | Trả lời tự nhiên, hiểu ngữ cảnh tốt, rẻ | Không đọc được ảnh |
| `aihay/hayvl-1` | Đọc được ảnh, rẻ nhất | Văn phong yếu hơn, đôi khi bịa |
| `openai/gpt-*` | Chất lượng cao, đọc được ảnh | Đắt hơn, có lúc lỗi 503 từ phía nhà cung cấp |
| `aistudio/gemini-flash-lite-latest` | Nhanh, đọc được ảnh, có hạn mức miễn phí (Google AI Studio) | Bản miễn phí giới hạn số lượt/phút và Google có thể dùng dữ liệu để cải thiện sản phẩm |
| `aistudio/gemini-flash-latest` | Trả lời tốt hơn bản lite (Google AI Studio) | Chậm hơn, hạn mức miễn phí thấp hơn |

| `aistudio/gemini-3.8-flash` | Đọc ảnh tốt nhất trong các lần thử (hóa đơn, ảnh chụp), trả lời tự nhiên | Cần key Google AI Studio |

Cấu hình gợi ý: dùng `aistudio/gemini-3.8-flash` (hoặc `google/gemini-3.1-flash-lite` nếu chỉ có key AI Hay) làm model chính, `aihay/hayvl-1` làm model dự phòng.

### Các cài đặt chính

| Cài đặt | Ý nghĩa |
|---|---|
| Số tin ngữ cảnh | Số tin nhắn trước đó gửi kèm cho AI (1–20) |
| Tối đa trả lời / phút | Giới hạn số lần trả lời trong mỗi hội thoại |
| Đọc ảnh / Số ảnh tối đa | Gửi ảnh cho AI xem (0–4 ảnh mỗi lần) |
| Chỉ trả lời khi chắc chắn | Cho phép AI bỏ qua tin nó không trả lời được |
| Chỉ trả lời khi được gọi bằng cú pháp | Chỉ trả lời tin có cú pháp gọi bot. Danh sách cú pháp sửa được, mặc định `@bot, /bot` |
| Prompt riêng | Hướng dẫn riêng cho từng hội thoại (xưng hô, phong cách…) |
| Cú pháp gọi bot (riêng) | Trong **Tùy chỉnh** của từng hội thoại: theo cài đặt chung / luôn cần cú pháp (nên dùng cho nhóm) / không cần |

### Gọi bot bằng cú pháp

- Cú pháp phải đứng riêng như một từ, không phân biệt hoa thường: `@bot ơi`, `/Bot giúp` được nhận; `robot`, `@botnet` hay địa chỉ email có chữ bot thì không.
- Cú pháp được cắt khỏi tin trước khi gửi cho AI. Nếu chỉ gõ `@bot` không kèm nội dung, AI đọc đoạn chat gần nhất để đoán người gọi cần gì.
- **Chính bạn gọi bot:** trong hội thoại đã bật Auto-chat, gõ `@bot <yêu cầu>` thì bot trả lời ngay, kể cả khi bạn gõ từ điện thoại. Câu trả lời gửi từ tài khoản của bạn nên mọi người trong chat đều thấy. Tin `@bot` cũ không được trả lời lại sau khi khởi động lại bot.

## Truy cập từ điện thoại / máy khác trong mạng nội bộ

1. Trên máy chạy bot, mở menu **👤 Tài khoản → Bảo mật & truy cập LAN** và đặt mật khẩu (tối thiểu 8 ký tự).
2. Bật **Cho phép truy cập trong mạng nội bộ**. Dashboard sẽ hiện địa chỉ dạng `http://192.168.x.x:3456`.
3. Mở địa chỉ đó trên thiết bị cùng Wi-Fi rồi đăng nhập. Nên cho trình duyệt lưu mật khẩu để lần sau đăng nhập nhanh bằng vân tay hoặc Face ID.
4. Nếu Windows Firewall hỏi, chỉ cho phép Node.js trên mạng **Private**.

**Bảo mật:**
- Mật khẩu được băm bằng scrypt trước khi lưu.
- Nhập sai 5 lần thì bị khóa 5 phút.
- Chỉ nhận kết nối từ địa chỉ IP nội bộ.
- Chỉ máy chạy bot mới đổi được cài đặt bảo mật.
- Kết nối trong mạng nội bộ là **HTTP không mã hóa**, nên chỉ bật ở mạng tin cậy.

## Cấu trúc thư mục

```
index.js            Máy chủ HTTP + API cho dashboard, bảo mật, truy cập LAN
lib/zalo.js         Điều khiển Chrome/Zalo Web: đọc tin, chụp ảnh, gửi trả lời
lib/aihay.js        Gọi AI Hay / Google AI Studio: tạo prompt theo ngữ cảnh, vision, model dự phòng
lib/store.js        Đọc/ghi config.json an toàn (ghi nguyên tử, kiểm tra giá trị)
lib/auth.js         Mật khẩu (scrypt), phiên đăng nhập, chống dò mật khẩu
public/             Giao diện dashboard và trang đăng nhập
scripts/            Công cụ kiểm tra thông tin bảo mật trước khi commit
```

## Dữ liệu riêng tư (không được commit)

Các file và thư mục sau đã có trong `.gitignore`. **Không chia sẻ chúng**:

- `.env`: API key
- `config.json`: danh sách hội thoại, cài đặt, mật khẩu dashboard đã băm
- `user_data_chrome/`, `user_data/`: phiên đăng nhập Zalo. Ai có thư mục này có thể dùng tài khoản Zalo của bạn.

## Xử lý sự cố

| Hiện tượng | Cách xử lý |
|---|---|
| `Thiếu hoặc sai token phiên` | Tải lại dashboard (Ctrl+F5) |
| Google báo lỗi `429` | Hết hạn mức miễn phí theo phút/ngày. Bot tự chuyển sang model dự phòng |
| Google báo lỗi `404 ... no longer available` | Model cũ đã ngừng cho người dùng mới, chọn model `-latest` hoặc bản mới hơn |
| AI báo lỗi `503 upstream_unavailable` | Lỗi phía nhà cung cấp model. Đặt model dự phòng hoặc đổi model khác |
| Log hiện `[ngữ cảnh: 0 tin trước]` hoặc bot không nhận ra ảnh | Zalo Web có thể đã đổi giao diện, cần cập nhật các selector trong `lib/zalo.js` |
| Chrome báo hồ sơ đang được dùng | Đóng các cửa sổ Chrome đang dùng thư mục `user_data_chrome` rồi khởi động lại bot |
| Điện thoại không vào được dashboard | Kiểm tra cùng Wi-Fi, mạng Windows đang đặt là *Private*, và tường lửa đã cho phép Node.js |
