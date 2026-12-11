'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Phone } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * Account-level switch for WhatsApp voice calling. Flipping it tells
 * Meta to enable the Calling API on the business number (which is what
 * makes WhatsApp show its call button) and unlocks the dial button in
 * the inbox. Admin-only to change.
 */
export function CallingSettingsCard() {
  const t = useTranslations('Calls.settings');
  const { canEditSettings } = useAuth();
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/whatsapp/calls/settings')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data) => {
        if (cancelled) return;
        setConfigured(Boolean(data.configured));
        setEnabled(Boolean(data.calling_enabled));
      })
      .catch(() => {
        if (!cancelled) toast.error(t('loadError'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  const handleToggle = useCallback(
    async (next: boolean) => {
      setSaving(true);
      try {
        const res = await fetch('/api/whatsapp/calls/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          toast.error(data.error || t('error'));
          return;
        }
        setEnabled(next);
        toast.success(next ? t('turnedOn') : t('turnedOff'));
        // The dial button reads this once on load; a reload keeps the
        // whole dashboard consistent without extra plumbing.
        if (next) setTimeout(() => window.location.reload(), 800);
      } catch {
        toast.error(t('error'));
      } finally {
        setSaving(false);
      }
    },
    [t],
  );

  return (
    <Card className="border-border bg-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Phone className="size-4 text-primary" />
          {t('title')}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t('description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-center justify-between gap-4">
          <span className="text-sm font-medium text-foreground">{t('toggle')}</span>
          <Switch
            checked={enabled}
            disabled={loading || saving || !configured || !canEditSettings}
            onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
          />
        </label>
        {!loading && !configured && (
          <p className="text-xs text-muted-foreground">{t('notConfigured')}</p>
        )}
        {!loading && configured && !canEditSettings && (
          <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
        )}
        <p className="text-xs text-muted-foreground">{t('requirements')}</p>
      </CardContent>
    </Card>
  );
}
