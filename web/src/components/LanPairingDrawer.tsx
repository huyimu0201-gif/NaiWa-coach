import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Loader2, RefreshCw, ShieldCheck, Smartphone, Wifi, X } from 'lucide-react';
import { studyApi } from '@/lib/api';
import { extractQrPath } from '@/lib/assets';
import type { Lang, LanInfo } from '@/lib/types';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import { toast } from '@/components/ui/sonner';

export interface LanPairingDrawerProps {
  open: boolean;
  onClose: () => void;
  lang: Lang;
}

/** Keep the once-only PIN in this drawer for the lifetime of this opening. */
export function LanPairingDrawer({ open, onClose, lang }: LanPairingDrawerProps) {
  const zh = lang === 'zh';
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setInfo(null);
    if (!open) return;
    setLoading(true);
    void studyApi.lanInfo()
      .then(result => { if (live) setInfo(result); })
      .catch(() => { if (live) setInfo(null); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, refresh]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
    } catch {
      toast.error(zh ? '复制失败，请手动选中地址。' : 'Select and copy the address manually.');
    }
  }

  const path = useMemo(() => extractQrPath(info?.qr_svg ?? ''), [info?.qr_svg]);
  const secure = info?.urls?.[0]?.startsWith('https://');
  return (
    <VaulDrawerShell open={open} onClose={onClose} overlayId="lan-pairing-drawer"
      testId="lan-pairing-drawer" maxWidthClass="max-w-lg">
      <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <Smartphone size={20} className="text-[var(--accent)]" />
          {zh ? '手机与平板配对' : 'Pair your phone or tablet'}
        </h2>
        <button type="button" onClick={onClose} aria-label={zh ? '关闭配对' : 'Close pairing'}
          className="inline-flex shrink-0 items-center gap-1 rounded-xl p-2 hover:bg-[var(--side)]"><X size={16} />{zh ? '关闭' : 'Close'}</button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-sm leading-relaxed">
        {loading ? (
          <p role="status" className="flex items-center gap-2 text-[var(--mute)]">
            <Loader2 size={17} className="animate-spin" /> {zh ? '检查配对状态…' : 'Checking connection…'}
          </p>
        ) : !info ? (
          <p role="alert">{zh ? '无法读取配对状态，请检查电脑服务后重试。' : 'Could not check pairing. Check the desktop service and retry.'}</p>
        ) : info.enabled === false || !info.urls?.length ? (
          <>
            <h3 className="flex items-center gap-2 font-semibold">
              <Wifi size={17} />
              {info?.enabled === false ? (zh ? '当前只允许本机访问' : 'This computer only')
                : (zh ? '没有可用的局域网地址' : 'No LAN address available')}
            </h3>
            {info.enabled === false ? <div className="space-y-2" data-testid="lan-local-only">
              <p>{zh ? '本次启动未开放手机配对。可继续在本机复习。若有权限，请先从托盘退出程序，再在程序目录用 PowerShell 重新启动。'
                : 'Pairing is disabled for this launch. Keep studying locally or, if authorized, exit from the tray and restart in PowerShell from the app folder.'}</p>
              <code className="select-all">.\NaiWa-Coach.exe desktop --lan</code>
              <p className="text-[var(--warn)]">{zh ? '此命令使用未加密的 HTTP，仅限可信局域网。重新启动后再打开配对页。'
                : 'Unencrypted HTTP. Use only on a trusted LAN and reopen pairing after restart.'}</p>
            </div> : <p className="text-[var(--mute)]">{zh
              ? '局域网服务已开启。请将手机和电脑连到同一个可信网络，再刷新配对状态。'
              : 'LAN service is on. Connect both devices to a trusted network and refresh pairing status.'}</p>}
            <details className="space-y-3">
              <summary className="cursor-pointer">{zh ? '高级帮助 · 启动局域网服务' : 'Advanced · LAN server'}</summary>
            <section className="space-y-2 rounded-2xl border border-[var(--line)] bg-[var(--card)] p-4">
              <h3 className="font-semibold">{zh ? '离线重开 · HTTPS' : 'Offline launch · HTTPS'}</h3>
              <code className="block break-words rounded-lg bg-[var(--side)] p-3">naiwa-coach serve --lan --cert chain.pem --key key.pem</code>
              <p className="text-[var(--mute)]">{zh
                ? '证书须覆盖访问 IP 并受手机信任。固定使用同一协议、地址与端口，才可复用离线记录。'
                : 'Trust a certificate covering the IP address. Keep the same protocol, address and port to reuse offline data.'}</p>
            </section>
            <section className="space-y-2 rounded-2xl border border-[var(--line)] bg-[var(--card)] p-4">
              <h3 className="font-semibold">{zh ? '在线直连 · HTTP' : 'Online access · HTTP'}</h3>
              <code className="block rounded-lg bg-[var(--side)] p-3">naiwa-coach serve --lan</code>
              <p className="text-[var(--warn)]">{zh ? '连接未加密，断网后请保留当前页面。' :
                'Unencrypted connection. Keep the page open if disconnected.'}</p>
            </section>
            </details>
          </>
        ) : (
          <>
            <div className="flex items-start gap-2 rounded-xl bg-[var(--side)] p-4">
              {secure ? <ShieldCheck size={17} className="mt-1 shrink-0 text-[var(--good)]" />
                : <Wifi size={17} className="mt-1 shrink-0 text-[var(--warn)]" />}
              <p>{secure ? (zh
                ? '先添加到主屏幕，再从主屏幕打开并配对。看到“离线可用”后即可断网重开。'
                : 'Add to Home Screen, then launch and pair from there. Wait for “Offline ready” before disconnecting.')
                : (zh ? '连接未加密，仅限可信网络。如需断网后继续使用，请保留当前页面。'
                  : 'Unencrypted HTTP. Use only on a trusted network. Offline launch needs trusted HTTPS with --cert and --key.')}</p>
            </div>
            <section className="space-y-3">
              <h3 className="font-semibold">{zh ? '1 · 手机连上同一局域网并扫码' : '1 · Scan on the same network'}</h3>
              {path && <svg viewBox="0 0 33 33" width={198} height={198} className="mx-auto rounded-xl"
                shapeRendering="crispEdges" role="img" aria-label={zh ? '局域网地址二维码' : 'LAN pairing QR code'}>
                <rect width="33" height="33" fill="#fff" /><path d={path} fill="#101418" />
              </svg>}
              {info.urls.map(url => <div key={url} className="flex items-center justify-between gap-2 rounded-xl border border-[var(--line)] px-3">
                <code className="select-all break-all">{url}</code>
                <button type="button" className="inline-flex min-h-11 shrink-0 items-center gap-2 text-[var(--accent)]"
                  onClick={() => void copy(url)}>
                  {copied === url ? <Check size={16} /> : <Copy size={16} />}
                  {copied === url ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
                </button>
              </div>)}
            </section>
            <section className="space-y-3">
              <h3 className="font-semibold">{zh ? '2 · 在手机上输入一次性配对码' : '2 · Enter this PIN on your device'}</h3>
              {info.pin ? (
                <div className="flex justify-center gap-2" data-testid="lan-pin-digits">
                  {info.pin.split('').map((digit, i) => <span key={i}
                    className="grid h-12 w-10 place-items-center rounded-xl bg-[var(--tint)] text-2xl font-semibold text-[var(--accent)]">
                    {digit}
                  </span>)}
                </div>
              ) : <p className="text-[var(--warn)]">{zh ? '配对码已使用或失效。重启服务后可重新配对。' :
                'PIN used or expired. Restart the desktop server to pair again.'}</p>}
              <p className="text-[var(--mute)]">{zh
                ? '配对码从服务启动起 10 分钟内有效，最多尝试 5 次。手机仅获取在学课程名称和所选复习包，不接收模型密钥。'
                : 'This PIN expires 10 minutes after server startup or after five attempts. Your phone receives active course names and the selected pack, never model keys.'}</p>
            </section>
          </>
        )}
        {!loading && info?.enabled !== false && <button type="button" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[var(--tint)] px-4 font-semibold text-[var(--accent)]"
          onClick={() => setRefresh(value => value + 1)}>
          <RefreshCw size={16} /> {zh ? '刷新配对状态' : 'Refresh pairing status'}
        </button>}
      </div>
    </VaulDrawerShell>
  );
}
