'use strict';
/**
 * Test THẬT (có GHI dữ liệu bên Basso — khác test-basso.js chỉ đọc) cho API mới
 * refreshArrivedVnContent, trên môi trường Basso trỏ bởi .env (vd server test
 * https://basso.itbee-gitlab.com/) — KHÔNG chạy trên production khi chưa chắc kết quả.
 * Chạy: node scripts/test-refresh-content-live.js
 *
 * Mặc định tự lấy đơn ĐẦU TIÊN từ getOrders() để thử. Muốn chỉ định đúng 1 đơn:
 *   node scripts/test-refresh-content-live.js <customerId> <dateInventory>
 * Muốn chọn khách khác bằng tên/SĐT (giống ô tìm kiếm trên dashboard):
 *   node scripts/test-refresh-content-live.js --key="0987654321"
 */
const config = require('../server/config');
const { getOrders, refreshArrivedVnContent } = require('../server/bassoApi');

const ok = (s) => console.log(`✅ ${s}`);
const bad = (s) => console.log(`❌ ${s}`);
const info = (s) => console.log(`   ${s}`);

(async () => {
  console.log('=== Test THẬT refreshArrivedVnContent (có ghi dữ liệu Basso) ===\n');
  console.log(`BASSO_API_BASE_URL = ${config.basso.baseUrl || '(trống)'}`);
  if (config.basso.useMock) {
    bad('Đang ở chế độ MOCK — điền BASSO_API_BASE_URL trong .env trỏ đúng server test rồi chạy lại.');
    process.exit(1);
  }

  const keyArg = process.argv.slice(2).find((a) => a.startsWith('--key='));
  const searchKey = keyArg ? keyArg.slice('--key='.length) : null;
  let customerId = !searchKey && process.argv[2] ? Number(process.argv[2]) : null;
  let dateInventory = !searchKey && process.argv[3] ? Number(process.argv[3]) : null;

  if (customerId == null || dateInventory == null) {
    let o;
    try {
      const res = await getOrders({ pageSize: 5, key: searchKey || undefined });
      o = (res.orders || [])[0];
    } catch (err) {
      bad('getOrders lỗi (không tự lấy được đơn mẫu).');
      info('Lỗi gốc: ' + String(err && err.message || err));
      info('Gợi ý: kiểm tra BASSO_API_KEY/BASSO_EMAIL/BASSO_PASS/BASSO_API_BASE_URL đúng cho server này chưa.');
      process.exit(2);
    }
    if (!o) { bad(searchKey ? `Không tìm thấy đơn nào khớp "${searchKey}".` : 'Không có đơn nào để thử — truyền tay customerId dateInventory.'); process.exit(2); }
    customerId = o.customerId;
    dateInventory = o.dateInventory;
    info(`Dùng đơn mẫu: #${o.id} · ${o.customerName} · ${o.phone} · ${o.warehouseDate}`);
    info(`  -> customerId=${customerId} dateInventory=${dateInventory} (lưu lại để test lần sau trỏ ĐÚNG đơn này: node scripts/test-refresh-content-live.js ${customerId} ${dateInventory})`);
    info(`ND đang có TRƯỚC khi sinh lại: ${JSON.stringify(o.noiDungBaoHang || '(rỗng)')}`);
  }

  try {
    const t0 = Date.now();
    const r = await refreshArrivedVnContent({ customerId, dateInventory });
    ok(`refreshArrivedVnContent OK (${Date.now() - t0}ms)`);
    info(`content mới: ${JSON.stringify(r.content)}`);
    info(`content_ship (không đổi bởi action này): ${JSON.stringify(r.contentShip)}`);
  } catch (err) {
    bad('refreshArrivedVnContent lỗi.');
    info('Lỗi gốc: ' + String(err && err.message || err));
    process.exit(3);
  }

  console.log('\n🎉 Gọi thành công — so lại nội dung trên trang basso.vn (hoặc server test) để chắc khớp.');
})();
