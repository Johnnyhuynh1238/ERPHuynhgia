import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireMuaHang } from "@/lib/estimate";
import { cleanAlloc, validateAlloc, type BudgetAlloc } from "@/lib/mh-budget-alloc";

export const runtime = "nodejs";

type OrderItem = { key: string; name: string; unit: string; qty: number; price: number };

// Hạng mục hợp lệ của dự án (để kiểm alloc).
async function validLineIds(projectId: string): Promise<Set<string>> {
  const rows = await prisma.projectBudgetPlanLine.findMany({
    where: { plan: { projectId } },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

// Dựng alloc từ body (budgetAlloc ưu tiên; budgetLineId legacy → 1 phần tử phủ total).
// Kiểm khi CÓ gắn; rỗng = bỏ gắn (cho phép ở bước sửa). Trả {alloc} hoặc {error}.
async function allocFromBody(
  body: Record<string, unknown>,
  projectId: string,
  total: number,
): Promise<{ alloc: BudgetAlloc[] } | { error: string }> {
  let alloc = cleanAlloc(body.budgetAlloc);
  if (!("budgetAlloc" in body) && body.budgetLineId) {
    alloc = [{ lineId: String(body.budgetLineId), amount: total }];
  }
  if (alloc.length) {
    const err = validateAlloc(alloc, await validLineIds(projectId), total);
    if (err) return { error: err };
  }
  return { alloc };
}

const STATUSES = ["draft", "ordered", "received", "paid"] as const;
type St = (typeof STATUSES)[number];

// PATCH: sửa đơn. Body có thể có:
//   supplierName, supplierId, status, orderDate(ISO), deliveryDate("YYYY-MM-DD"|null),
//   note, budgetLineId(hạng mục ngân sách của CẢ ĐƠN, null = bỏ gắn),
//   items(OrderItem[] — sửa tên/đvt/SL/đơn giá theo thứ tự, KT+admin đều được, tính lại total),
//   prices(number[] — legacy, chỉ đổi đơn giá) — dùng khi không gửi items.
export async function PATCH(
  req: Request,
  { params }: { params: { id: string; orderId: string } },
) {
  const { user, isKeToan, error } = await requireMuaHang();
  if (error) return error;

  const order = await prisma.mhOrder.findFirst({
    where: { id: params.orderId, projectId: params.id },
  });
  if (!order) return NextResponse.json({ message: "Không thấy đơn" }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

  // Đơn ĐÃ TRẢ (paid — đã gắn sổ quỹ) → khoá. NGOẠI LỆ: admin được sửa RIÊNG hạng
  // mục ngân sách của đơn (budgetLineId) để thống kê; giữ nguyên tên/SL/giá/total.
  if (order.status === "paid") {
    const isAdmin = !isKeToan;
    if (isAdmin && ("budgetAlloc" in body || "budgetLineId" in body)) {
      // Đơn đã trả: total cố định → alloc phải khớp order.total (nếu có gắn).
      const res = await allocFromBody(body, params.id, Number(order.total));
      if ("error" in res) return NextResponse.json({ message: res.error }, { status: 400 });
      await prisma.mhOrder.update({
        where: { id: order.id },
        data: { budgetAlloc: res.alloc, budgetLineId: res.alloc[0]?.lineId ?? null },
      });
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json(
      { message: "Đơn đã thanh toán (gắn sổ quỹ) — chỉ admin sửa được hạng mục." },
      { status: 403 },
    );
  }

  // KS đã nhận qua máy vật tư (receivedAt có, status còn 'ordered') = chờ KT/sếp chốt trên
  // link Kế toán. Máy tự ghi công nợ khi chốt → ERP không cho đổi trạng thái tay (kể cả admin).
  if (
    order.status === "ordered" &&
    order.receivedAt &&
    typeof body.status === "string" &&
    body.status !== "ordered"
  ) {
    return NextResponse.json(
      { message: "Đơn KS đã nhận, đang chờ duyệt trên link Kế toán — không đổi trạng thái ở ERP." },
      { status: 409 },
    );
  }

  // Kế toán với đơn đã nhận (received — công nợ / chờ thanh toán): CHỈ được sửa NCC
  // (đổi ghi công nợ ↔ thanh toán ngay), không được đụng vật tư / giá / ngày. Admin sửa mọi thứ.
  const ktNccOnly = isKeToan && order.status === "received";

  const data: Record<string, unknown> = {};

  // NCC chuẩn hoá ở DB trigger trg_mh_orders_fill_supplier (đồng bộ id ↔ tên mọi nơi).
  if ("supplierName" in body) data.supplierName = String(body.supplierName || "").trim() || null;
  if ("supplierId" in body) data.supplierId = body.supplierId ? String(body.supplierId) : null;
  if ("note" in body) data.note = String(body.note || "").trim() || null;
  // Hạng mục ngân sách (alloc) xử lý SAU khi tính total mới (bên dưới) để kiểm Σ = total.

  if (typeof body.status === "string" && (STATUSES as readonly string[]).includes(body.status)) {
    data.status = body.status as St;
  }
  if (typeof body.orderDate === "string") {
    const d = new Date(body.orderDate);
    if (!isNaN(d.getTime())) data.orderDate = d;
  }
  if ("deliveryDate" in body) {
    const v = body.deliveryDate;
    if (!v) data.deliveryDate = null;
    else {
      const d = new Date(String(v));
      if (!isNaN(d.getTime())) data.deliveryDate = d;
    }
  }

  // Đơn TRẢ NGAY (không NCC) bắt buộc có ngày nhận (để lên kế hoạch chi ngày nhận hàng).
  const finalSupplierName =
    "supplierName" in data ? (data.supplierName as string | null) : order.supplierName;
  const finalSupplierId = "supplierId" in data ? (data.supplierId as string | null) : order.supplierId;
  const finalDelivery = "deliveryDate" in data ? (data.deliveryDate as Date | null) : order.deliveryDate;
  if (!finalSupplierName && !finalSupplierId && !finalDelivery) {
    return NextResponse.json(
      { message: "Đơn trả ngay (không NCC) bắt buộc nhập ngày nhận hàng" },
      { status: 400 },
    );
  }

  // Sửa vật tư (tên/đvt/SL/đơn giá) — KT + admin đều được. Giữ it.key GỐC để neo dự toán.
  const orig = order.items as unknown as OrderItem[];
  if (Array.isArray(body.items)) {
    const items = (body.items as unknown[]).map((raw, i) => {
      const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const base = orig[i];
      const qty = Number(o.qty);
      const price = Math.round(Number(o.price));
      const name = String(o.name ?? base?.name ?? "").trim();
      const unit = String(o.unit ?? base?.unit ?? "").trim();
      return {
        key: String(o.key ?? base?.key ?? `${name}|${unit}`),
        name,
        unit,
        qty: Number.isFinite(qty) && qty > 0 ? qty : base?.qty ?? 0,
        price: Number.isFinite(price) && price >= 0 ? price : base?.price ?? 0,
      } as OrderItem;
    });
    data.items = items;
    data.total = items.reduce((s, it) => s + it.qty * it.price, 0);
  } else if (Array.isArray(body.prices)) {
    // legacy: chỉ đổi đơn giá theo index.
    const items = orig.map((it, i) => {
      const p = Math.round(Number((body.prices as unknown[])[i]));
      return { ...it, price: Number.isFinite(p) && p >= 0 ? p : it.price };
    });
    data.items = items;
    data.total = items.reduce((s, it) => s + it.qty * it.price, 0);
  }

  // Hạng mục ngân sách: alloc phải khớp TỔNG ĐƠN MỚI (sau khi sửa vật tư). Bỏ gắn = alloc rỗng.
  if ("budgetAlloc" in body || "budgetLineId" in body) {
    const finalTotal = Number("total" in data ? (data.total as number) : order.total);
    const res = await allocFromBody(body, params.id, finalTotal);
    if ("error" in res) return NextResponse.json({ message: res.error }, { status: 400 });
    data.budgetAlloc = res.alloc;
    data.budgetLineId = res.alloc[0]?.lineId ?? null;
  }

  // Ảnh chứng minh nhận hàng: [{url,kind}] kind=phieu|hang, url phải minio://
  type RImg = { url: string; kind: "phieu" | "hang" };
  let finalImages = (order.receiptImages as unknown as RImg[]) || [];
  if (Array.isArray(body.receiptImages)) {
    finalImages = (body.receiptImages as unknown[])
      .map((raw) => {
        const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const url = String(o.url || "");
        const kind = String(o.kind || "") === "phieu" ? "phieu" : "hang";
        return { url, kind } as RImg;
      })
      .filter((x) => x.url.startsWith("minio://"));
    data.receiptImages = finalImages;
  }

  // Chuyển sang "đã nhận": KẾ TOÁN bắt buộc đủ ≥1 phiếu nhận + ≥1 ảnh hàng (admin miễn).
  // (Đơn "paid" đã return sớm ở trên nên order.status không còn là "paid".)
  const toReceived = data.status === "received" && order.status !== "received";
  if (toReceived) {
    if (isKeToan) {
      const hasPhieu = finalImages.some((x) => x.kind === "phieu");
      const hasHang = finalImages.some((x) => x.kind === "hang");
      if (!hasPhieu || !hasHang) {
        return NextResponse.json(
          { message: "Cần ảnh Phiếu nhận hàng và ảnh Hàng thực tế trước khi xác nhận đã nhận." },
          { status: 422 },
        );
      }
    }
    data.receivedAt = new Date();
    data.receivedBy = user!.id;

    // Trả tiền TRƯỚC khi nhận hàng: lệnh chi gắn đơn (source_type='mua_hang_order') có thể đã
    // được ghi "đã chi" khi đơn còn 'ordered' → flip lúc chi (guard status='received') không chạy,
    // đơn kẹt 'received' = "Chờ thanh toán" mãi. Ở mốc nhận hàng, nếu tổng đã chi ≥ tổng đơn →
    // nhảy thẳng 'paid'. (finalTotal lấy total mới nếu đơn này sửa giá trong cùng request.)
    const finalTotal = Number("total" in data ? (data.total as number) : order.total);
    const agg = await prisma.expense.aggregate({
      where: { sourceType: "mua_hang_order", sourceId: order.id, status: "paid" },
      _sum: { paidAmount: true },
    });
    const paidSum = Number(agg._sum.paidAmount ?? 0);
    if (finalTotal > 0 && paidSum >= finalTotal) {
      data.status = "paid";
    }
  }

  // "Đã thanh toán" CHỈ khi lệnh chi gắn đơn đã CHI đủ (sổ quỹ). Trước đây KT bỏ trống NCC trên đơn
  // đã nhận → client gửi 'paid' ngay, đơn hiện "Đã thanh toán" trong khi lệnh chi còn chờ duyệt
  // (PO-DA-2026-006-039, 16/12). Chưa chi đủ → giữ 'received' = "Chờ thanh toán"; lệnh chi
  // ghi đã chi (mark-paid / _phieu.py) tự flip received → paid.
  if (data.status === "paid") {
    const finalTotal = Number("total" in data ? (data.total as number) : order.total);
    if (finalTotal > 0) {
      const agg = await prisma.expense.aggregate({
        where: { sourceType: "mua_hang_order", sourceId: order.id, status: "paid" },
        _sum: { paidAmount: true },
      });
      if (Number(agg._sum.paidAmount ?? 0) < finalTotal) data.status = "received";
    }
  }

  // KT + đơn đã nhận: chỉ giữ lại thay đổi NCC + status (received/paid), bỏ mọi field khác.
  if (ktNccOnly) {
    const allowed: Record<string, unknown> = {};
    if ("supplierName" in data) allowed.supplierName = data.supplierName;
    if ("supplierId" in data) allowed.supplierId = data.supplierId;
    if (data.status === "received" || data.status === "paid") allowed.status = data.status;
    for (const k of Object.keys(data)) delete data[k];
    Object.assign(data, allowed);
  }

  const updated = await prisma.mhOrder.update({ where: { id: order.id }, data });
  return NextResponse.json({ id: updated.id, total: Number(updated.total), status: updated.status });
}

// DELETE: xoá đơn (số đã đặt sẽ trừ lại ở client vì tính từ danh sách đơn).
export async function DELETE(
  _req: Request,
  { params }: { params: { id: string; orderId: string } },
) {
  const { isKeToan, error } = await requireMuaHang();
  if (error) return error;

  const order = await prisma.mhOrder.findFirst({
    where: { id: params.orderId, projectId: params.id },
    select: { id: true, status: true, receivedAt: true },
  });
  if (!order) return NextResponse.json({ message: "Không thấy đơn" }, { status: 404 });

  // Kế toán KHÔNG được xoá đơn đã nhận / đã thanh toán (đã ghi công nợ NCC).
  if (isKeToan && (order.status === "received" || order.status === "paid" || order.receivedAt)) {
    return NextResponse.json(
      { message: "Đơn đã nhận — kế toán không được xoá. Liên hệ admin." },
      { status: 403 },
    );
  }

  await prisma.mhOrder.delete({ where: { id: order.id } });
  return NextResponse.json({ ok: true });
}
