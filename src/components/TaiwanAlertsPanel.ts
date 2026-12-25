/**
 * TaiwanAlertsPanel - NCDR 災害示警
 */
import { Panel } from './Panel';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';
import { ALERT_LEVELS, summarizeAreas, type HazardAlert } from '@/services/taiwan/map-feeds';

const time = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
};

/** Shared by the panel and the map popup. */
export function renderAlert(alert: HazardAlert): string {
  const { rgb, label } = ALERT_LEVELS[alert.level];
  const color = `rgb(${rgb.join(',')})`;
  const areas = summarizeAreas(alert.areas);
  const url = alert.url ? sanitizeUrl(alert.url) : '';
  const until = time(alert.expires);
  return `
    <details style="padding:7px 0 7px 9px;margin-bottom:4px;border-left:3px solid ${color};">
      <summary style="cursor:pointer;list-style:none;">
        <div style="font-size:13px;font-weight:600;">${escapeHtml(alert.headline)}</div>
        <div style="font-size:11px;color:var(--text-dim);margin-top:2px;">
          <span style="color:${color};">● ${label}</span>${until ? ` · 至 ${escapeHtml(until)}` : ''}${alert.sender ? ` · ${escapeHtml(alert.sender)}` : ''}
        </div>
        ${areas ? `<div style="font-size:11px;color:var(--text-dim);margin-top:2px;">${escapeHtml(areas)}</div>` : ''}
      </summary>
      <div style="font-size:12px;line-height:1.55;margin-top:6px;white-space:pre-line;">${escapeHtml(alert.description)}${alert.instruction ? `\n${escapeHtml(alert.instruction)}` : ''}</div>
      ${url ? `<a href="${url}" target="_blank" rel="noopener noreferrer" style="font-size:11px;">發布單位網站</a>` : ''}
    </details>`;
}

export class TaiwanAlertsPanel extends Panel {
  private openIds = new Set<string>();

  constructor() {
    super({ id: 'taiwan-alerts', title: '🚨 災害示警' });
    // Not setContent(): its delayed write would replace alerts that arrive within 150 ms
    this.content.innerHTML = '<div class="economic-empty">災害示警載入中...</div>';
  }

  /** null means the source is unavailable. */
  public updateAlerts(alerts: HazardAlert[] | null): void {
    const updated = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    let body: string;
    if (!alerts) {
      body = '<div class="economic-empty">目前無法取得災害示警，請以官方公告為準</div>';
    } else if (alerts.length === 0) {
      body = '<div class="economic-empty">目前沒有生效中的示警</div>';
    } else {
      const sorted = [...alerts].sort((a, b) =>
        ALERT_LEVELS[b.level].rank - ALERT_LEVELS[a.level].rank || (Date.parse(b.effective) || 0) - (Date.parse(a.effective) || 0));
      body = `<div style="font-size:11px;color:var(--text-dim);margin-bottom:8px;">${alerts.length} 則生效中，點選可看內容</div>
        ${sorted.map(a => `<div data-alert="${escapeHtml(a.id)}">${renderAlert(a)}</div>`).join('')}`;
    }

    // Keep whatever the reader has open across refreshes
    this.openIds = new Set([...this.content.querySelectorAll<HTMLElement>('[data-alert]')]
      .filter(el => el.querySelector('details')?.open).map(el => el.dataset.alert ?? ''));
    this.content.innerHTML = `
      <div class="economic-content">${body}</div>
      <div class="economic-footer"><span class="economic-source">國家災害防救科技中心 NCDR • ${updated}</span></div>`;
    this.content.querySelectorAll<HTMLElement>('[data-alert]').forEach(el => {
      const details = el.querySelector('details');
      if (details) details.open = this.openIds.has(el.dataset.alert ?? '');
    });
  }
}
