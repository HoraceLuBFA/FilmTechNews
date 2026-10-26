import { useState } from "react";
import { Link } from "react-router";
import { SUPPORT } from "@aihot/industry/site";
import wechatQr from "@aihot/industry/brand/support/wechat.png?url";
import alipayQr from "@aihot/industry/brand/support/alipay.jpg?url";
import { IconArrowLeft, IconArrowUpRight, IconDownload } from "../components/icons";
import { buttonClass } from "../components/ui/Controls";
import { pageMeta } from "../lib/seo";
import "../features/support/support.css";

export function headers() {
  return { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" };
}

export function meta() {
  return pageMeta({ title: SUPPORT.label, description: SUPPORT.description, path: SUPPORT.path });
}

const METHODS = [
  { id: "wechat", label: "微信", src: wechatQr, filename: "影视技术日报-微信收款码.png", width: 1490, height: 2030, crop: { x: 420, y: 518, size: 650 } },
  { id: "alipay", label: "支付宝", src: alipayQr, filename: "影视技术日报-支付宝收款码.jpg", width: 1440, height: 2160, crop: { x: 276, y: 802, size: 890 } },
] as const;

function PaymentCode({ method }: { method: (typeof METHODS)[number] }) {
  const [failed, setFailed] = useState(false);
  return (
    <section className={`support-method support-${method.id} card px-5 py-6 sm:px-6`} aria-labelledby={`support-${method.id}-title`}>
      <h2 id={`support-${method.id}-title`} className="text-center text-[16px] font-semibold text-ink">{method.label}</h2>
      {/* Only the display is clipped. The original pixels, quiet zone and downloadable image stay intact. */}
      <div className="mx-auto mt-4 w-full max-w-[280px] rounded-card bg-white p-6">
        {failed ? (
          <p role="status" className="flex aspect-square items-center text-center text-[13px] leading-6 text-[#59656b]">二维码暂时无法显示，请尝试打开原图。</p>
        ) : (
          <div className="relative aspect-square overflow-hidden">
            <img src={method.src} alt={`${method.label}收款二维码`} width={method.width} height={method.height} onError={() => setFailed(true)} className="absolute h-auto max-w-none" style={{ width: `${method.width / method.crop.size * 100}%`, left: `${-method.crop.x / method.crop.size * 100}%`, top: `${-method.crop.y / method.crop.size * 100}%` }} />
          </div>
        )}
      </div>
      <p className="mt-3 text-center text-[12.5px] text-ink-3">收款人：Horace（**河）</p>
      <p className="mt-4 hidden text-center text-[13px] leading-6 text-ink-3 sm:block">使用{method.label}扫一扫，金额随意。</p>
      <p className="mx-auto mt-4 max-w-[24em] text-center text-[13px] leading-6 text-ink-3 sm:hidden">保存二维码后，打开{method.label}“扫一扫”，从相册选择图片。</p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
        <a href={method.src} download={method.filename} className={buttonClass("secondary", "lg")}>
          <IconDownload size={15} /> 保存二维码
        </a>
        <a href={method.src} target="_blank" rel="noopener noreferrer" aria-label={`打开${method.label}收款码原图（新标签页）`} className="inline-flex min-h-11 items-center gap-1 text-[13px] text-ink-3 hover:text-accent">
          打开原图 <IconArrowUpRight size={13} />
        </a>
      </div>
      <p className="mt-2 text-center text-[12px] leading-5 text-ink-4 sm:hidden">也可打开原图后长按保存。</p>
    </section>
  );
}

export default function SupportPage() {
  return (
    <div className="mx-auto max-w-[760px] pb-8 pt-5 lg:pt-4">
      <header>
        <h1 className="text-[25px] font-bold tracking-[-0.02em] text-ink sm:text-[28px]">{SUPPORT.title}</h1>
        <p className="mt-3 max-w-[44em] text-[14.5px] leading-[1.9] text-ink-3">{SUPPORT.description}</p>
      </header>

      <div className="support-payment-group mt-7">
        <fieldset className="support-method-picker mb-4 flex rounded-control border border-line bg-bg-sunk p-1 sm:hidden">
          <legend className="sr-only">选择支持方式</legend>
          {METHODS.map((method, i) => (
            <label key={method.id} className="support-method-option relative flex-1">
              <input id={`support-${method.id}`} name="support-method" type="radio" value={method.id} defaultChecked={i === 0} className="peer sr-only" />
              <span className="flex min-h-11 items-center justify-center rounded-control text-[14px] font-medium text-ink-3 peer-checked:bg-surface peer-checked:text-ink peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">{method.label}</span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-2 sm:gap-5">
          {METHODS.map((method) => <PaymentCode key={method.id} method={method} />)}
        </div>
      </div>

      <Link to="/" className="mt-6 inline-flex min-h-11 items-center gap-1.5 text-[13px] text-ink-3 transition-colors hover:text-accent">
        <IconArrowLeft size={14} /> 继续阅读
      </Link>
    </div>
  );
}
