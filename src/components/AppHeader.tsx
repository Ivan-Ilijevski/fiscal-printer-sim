'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import LanguageSwitcher from '@/components/LanguageSwitcher';
import { useAuthSession } from '@/components/auth/SessionProvider';
import SignOutButton from '@/components/auth/SignOutButton';

interface AppHeaderProps {
  activeTab: 'receipts' | 'photos';
  title: string;
  specLine: string;
}

export default function AppHeader({ activeTab, title, specLine }: AppHeaderProps) {
  const locale = useLocale();
  const t = useTranslations();
  const { user } = useAuthSession();
  const displayName = user.name ?? user.email;

  return (
    <header className="rise mb-10 border-b-2 border-ink pb-6">
      <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <nav aria-label={t('nav.ariaLabel')} className="mb-4 inline-flex border border-rule bg-paper-2">
            <Link
              href={`/${locale}`}
              aria-current={activeTab === 'receipts' ? 'page' : undefined}
              className={`flex h-8 items-center px-3 font-mono text-[11px] font-medium tracking-[0.09em] uppercase transition-colors ${
                activeTab === 'receipts' ? 'bg-ink text-paper' : 'text-ink-3 hover:bg-sheet hover:text-ink'
              }`}
            >
              {t('nav.receipts')}
            </Link>
            <Link
              href={`/${locale}/photos`}
              aria-current={activeTab === 'photos' ? 'page' : undefined}
              className={`flex h-8 items-center border-l border-rule px-3 font-mono text-[11px] font-medium tracking-[0.09em] uppercase transition-colors ${
                activeTab === 'photos' ? 'bg-ink text-paper' : 'text-ink-3 hover:bg-sheet hover:text-ink'
              }`}
            >
              {t('nav.photos')}
            </Link>
          </nav>

          <h1 className="font-display text-[clamp(1.9rem,4vw,2.85rem)] leading-[1.05] font-bold tracking-[-0.02em] text-ink">
            {title}
          </h1>
          <p className="label-mono mt-2.5">{specLine}</p>
        </div>

        <div className="flex items-center justify-between gap-4 sm:justify-end">
          <div className="min-w-0">
            <p className="truncate font-mono text-[12px] text-ink">{displayName}</p>
            <p className="truncate font-mono text-[11px] text-ink-3">{user.email}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <LanguageSwitcher />
            <SignOutButton />
          </div>
        </div>
      </div>
    </header>
  );
}
