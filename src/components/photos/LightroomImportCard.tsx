'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

interface LightroomImportCardProps {
  /** Highlighted when the page was opened via `?from=shortcut` from iPad Apple Shortcuts. */
  fromShortcut: boolean;
  /** Number of photos just imported via the PWA Share Target service worker. */
  sharedCount: number;
  onImportBlobs: (files: Array<{ blob: Blob; name: string }>) => void;
}

export default function LightroomImportCard({
  fromShortcut,
  sharedCount,
  onImportBlobs,
}: LightroomImportCardProps) {
  const t = useTranslations('photos.lightroom');
  const locale = useLocale();

  const [origin, setOrigin] = useState('');
  const [clipboardStatus, setClipboardStatus] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);
  const [hasSw, setHasSw] = useState(false);

  useEffect(() => {
    setOrigin(window.location.origin);
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    setIsStandalone(standalone);
    setHasSw('serviceWorker' in navigator);
  }, []);

  // Support global Cmd/Ctrl+V paste anywhere on the page
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const images: Array<{ blob: Blob; name: string }> = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            images.push({ blob: file, name: file.name || `pasted-photo-${Date.now()}.png` });
          }
        }
      }
      if (images.length > 0) {
        e.preventDefault();
        onImportBlobs(images);
        setClipboardStatus(t('pastedSuccess', { count: images.length }));
      }
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [onImportBlobs, t]);

  async function handleReadClipboard() {
    setClipboardStatus(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.read) {
      setClipboardStatus(t('clipboardUnsupported'));
      return;
    }

    try {
      const clipItems = await navigator.clipboard.read();
      const imported: Array<{ blob: Blob; name: string }> = [];
      for (const item of clipItems) {
        const imageType = item.types.find((type) => type.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          const ext = imageType.includes('png') ? 'png' : 'jpg';
          imported.push({ blob, name: `lightroom-import-${Date.now()}.${ext}` });
        }
      }

      if (imported.length === 0) {
        setClipboardStatus(t('clipboardNoImage'));
        return;
      }

      onImportBlobs(imported);
      setClipboardStatus(t('pastedSuccess', { count: imported.length }));
    } catch {
      setClipboardStatus(t('clipboardDenied'));
    }
  }

  const shortcutUrl = origin ? `${origin}/${locale}/photos?from=shortcut` : `/${locale}/photos?from=shortcut`;

  async function handleCopyShortcutUrl() {
    try {
      await navigator.clipboard.writeText(shortcutUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      setCopiedUrl(false);
    }
  }

  return (
    <div className="space-y-3">
      {fromShortcut && (
        <div className="flex flex-col gap-3 border-2 border-stamp bg-stamp-wash p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <p className="font-mono text-[11px] font-semibold tracking-[0.09em] text-stamp uppercase">
              {t('shortcutBannerTitle')}
            </p>
            <p className="font-mono text-[12px] text-ink">{t('shortcutBannerHint')}</p>
          </div>
          <Button onClick={handleReadClipboard}>{t('pasteFromClipboard')}</Button>
        </div>
      )}

      {sharedCount > 0 && (
        <div className="border border-seal bg-sheet px-4 py-3">
          <p className="font-mono text-[12px] text-seal">{t('sharedImported', { count: sharedCount })}</p>
        </div>
      )}

      {clipboardStatus && (
        <p className="label-mono text-ink-2" role="status">
          {clipboardStatus}
        </p>
      )}

      <details className="group border border-rule bg-paper-2/70">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
          <div className="flex items-center gap-3">
            <span className="font-mono text-[11px] font-semibold tracking-[0.12em] text-stamp uppercase">
              {t('guideBadge')}
            </span>
            <span className="font-mono text-[12px] text-ink">{t('guideTitle')}</span>
          </div>
          <span className="label-mono group-hover:text-ink">
            <span className="group-open:hidden">+</span>
            <span className="hidden group-open:inline">−</span>
          </span>
        </summary>

        <div className="space-y-4 border-t border-rule px-4 py-4 font-mono text-[12px] text-ink-2">
          <div className="flex flex-wrap gap-2">
            <span className="border border-rule bg-sheet px-2 py-1 text-[10px] tracking-[0.08em] uppercase">
              PWA: {isStandalone ? t('statusInstalled') : t('statusBrowser')}
            </span>
            <span className="border border-rule bg-sheet px-2 py-1 text-[10px] tracking-[0.08em] uppercase">
              Share Target SW: {hasSw ? t('statusReady') : t('statusUnavailable')}
            </span>
          </div>

          <p className="leading-relaxed">{t('ipadRealityNote')}</p>

          <div className="space-y-2 border-l-2 border-stamp pl-3">
            <p className="font-semibold text-ink">{t('shortcutStepsTitle')}</p>
            <ol className="list-decimal space-y-1 pl-4 leading-relaxed">
              <li>{t('step1')}</li>
              <li>{t('step2')}</li>
              <li>{t('step3')}</li>
              <li>{t('step4')}</li>
            </ol>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="flex-1 truncate border border-rule bg-sheet px-3 py-2 text-[11px] text-ink">
              {shortcutUrl}
            </code>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" onClick={handleCopyShortcutUrl}>
                {copiedUrl ? t('copied') : t('copyUrl')}
              </Button>
              <Button type="button" size="sm" onClick={handleReadClipboard}>
                {t('pasteFromClipboard')}
              </Button>
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}
