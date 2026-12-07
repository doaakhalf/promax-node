import { DatePipe } from '@angular/common';
import { Component, inject, OnInit, signal } from '@angular/core';
import { map } from 'rxjs';
import { ApiService } from '../core/api.service';
import { PagedList } from '../core/paged-list';
import { ScrollSentinelComponent } from '../core/scroll-sentinel.component';
import { money } from '../core/money';

type Person = { id?: string; name?: string; email?: string | null };

type Transfer = { amount: number; reference?: string | null; transferredAt?: string };

type WithheldRow = {
  id: string;
  reason: 'no_assignment' | 'partial_follow_up';
  reasonLabel?: string;
  withheldAmount: number;
  withheldPlatformFee: number;
  athleteAmount: number;
  transfer?: Transfer | null;
  paidAmount: number;
  weeklyRate: number;
  payoutPercentage?: number;
  weekIndex?: number;
  weekStart?: string;
  weekEnd?: string;
  assignedDaysCount?: number;
  requiredDaysCount?: number;
  followUpApplied?: boolean;
  followUpDaysCount?: number | null;
  subscriptionId?: string;
  subscriptionPlan?: string;
  subscriptionStatus?: string;
  subscriptionStartDate?: string;
  subscriptionEndDate?: string;
  subscriptionCreatedAt?: string;
  grossAmount?: number;
  platformFee?: number;
  coachNetAmount?: number;
  coach?: Person;
  athlete?: Person;
};

type Summary = {
  totalWithheld?: number;
  totalPlatformFee?: number;
  totalAthleteAmount?: number;
  totalTransferred?: number;
  totalPending?: number;
  count?: number;
  byReason?: Record<string, { count: number; amount: number }>;
};

type Pagination = { page: number; totalPages: number; total: number };

@Component({
  selector: 'app-withheld-earnings',
  imports: [DatePipe, ScrollSentinelComponent],
  styles: `
    .filters { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: end; margin: 0.75rem 0; }
    .filters label { display: grid; gap: 0.2rem; font-size: 0.8rem; color: var(--muted); }
    .kpi.warn .num { color: var(--warning); }
    tr.row-open > td { border-bottom-color: transparent; }
    tr.expand-row > td {
      padding: 0;
      border-bottom: 1px solid var(--line);
      background: color-mix(in srgb, var(--accent) 6%, var(--panel));
    }
    .expand-panel {
      margin: 0 0.5rem 0.75rem;
      padding: 0.85rem;
      border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--line));
      border-radius: 10px;
      background: var(--panel);
    }
    .expand-panel dl.money-split { margin: 0; }
    .amount-withheld { color: var(--danger); font-weight: 600; }
  `,
  template: `
    <h1>Withheld earnings</h1>
    <p class="muted">
      Money for the athlete from weeks that are already over, either because the training was not
      fully assigned or because follow-up days were below the requirement: the coach share that was
      not paid out, plus the app fee on that same share.
    </p>

    @if (actionError()) { <p class="err">{{ actionError() }}</p> }
    @if (list.error()) { <p class="err">{{ list.error() }}</p> }

    <div class="kpis">
      <div class="card kpi warn">
        <div class="label">Still to transfer</div>
        <div class="num sm">{{ money(summary()?.totalPending) }}</div>
        <div class="muted">
          total {{ money(summary()?.totalAthleteAmount) }} · transferred {{ money(summary()?.totalTransferred) }}
        </div>
        <div class="muted">{{ summary()?.count ?? 0 }} week(s)</div>
        <div class="muted">
          coach {{ money(summary()?.totalWithheld) }} + app fee {{ money(summary()?.totalPlatformFee) }}
        </div>
      </div>
      <div class="card kpi">
        <div class="label">Not assigned</div>
        <div class="num sm">{{ money(summary()?.byReason?.['no_assignment']?.amount ?? 0) }}</div>
        <div class="muted">{{ summary()?.byReason?.['no_assignment']?.count ?? 0 }} week(s)</div>
      </div>
      <div class="card kpi">
        <div class="label">Follow-up below required</div>
        <div class="num sm">{{ money(summary()?.byReason?.['partial_follow_up']?.amount ?? 0) }}</div>
        <div class="muted">{{ summary()?.byReason?.['partial_follow_up']?.count ?? 0 }} week(s)</div>
      </div>
    </div>

    <div class="filters">
      <label>
        Reason
        <select [value]="reason" (change)="onReason($event)">
          <option value="">all reasons</option>
          <option value="no_assignment">Not assigned</option>
          <option value="partial_follow_up">Follow-up below required</option>
        </select>
      </label>
      <label>
        Week ended from
        <input type="date" [value]="from" (change)="onFrom($event)" />
      </label>
      <label>
        Week ended to
        <input type="date" [value]="to" (change)="onTo($event)" />
      </label>
    </div>

    <div class="card table-wrap">
      <table>
        <thead>
          <tr>
            <th>Week ended</th>
            <th>Coach</th>
            <th>Athlete</th>
            <th>Week</th>
            <th>Reason</th>
            <th>Assigned</th>
            <th>Follow-up</th>
            <th>Weekly rate</th>
            <th>Paid</th>
            <th>Coach withheld</th>
            <th>App fee</th>
            <th>For athlete</th>
            <th>Transfer</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          @for (r of list.items(); track r.id) {
            <tr [class.row-open]="expandedId() === r.id">
              <td>{{ r.weekEnd | date:'mediumDate' : 'UTC' }}</td>
              <td>
                <div>{{ r.coach?.name || '—' }}</div>
                <div class="muted">{{ r.coach?.email }}</div>
              </td>
              <td>
                <div>{{ r.athlete?.name || '—' }}</div>
                <div class="muted">{{ r.athlete?.email }}</div>
              </td>
              <td>
                W{{ r.weekIndex }}
                <div class="muted">
                  {{ r.weekStart | date:'MMM d' : 'UTC' }} → {{ r.weekEnd | date:'MMM d, y' : 'UTC' }}
                </div>
              </td>
              <td>{{ r.reasonLabel || r.reason }}</td>
              <td>{{ r.assignedDaysCount ?? 0 }}/{{ r.requiredDaysCount ?? 0 }}</td>
              <td>
                @if (r.followUpApplied) {
                  {{ r.followUpDaysCount ?? 0 }}/{{ r.requiredDaysCount ?? 0 }}
                } @else {
                  <span class="muted">rule off</span>
                }
              </td>
              <td>{{ money(r.weeklyRate) }}</td>
              <td>{{ money(r.paidAmount) }}</td>
              <td>{{ money(r.withheldAmount) }}</td>
              <td>{{ money(r.withheldPlatformFee) }}</td>
              <td class="amount-withheld">{{ money(r.athleteAmount) }}</td>
              <td>
                @if (r.transfer; as t) {
                  <span class="ok">Transferred {{ money(t.amount) }}</span>
                  <div class="muted">{{ t.transferredAt | date:'mediumDate' }}</div>
                  <div class="muted">{{ t.reference }}</div>
                } @else {
                  <button
                    class="btn sm"
                    type="button"
                    [disabled]="actingId() === r.id"
                    (click)="markTransferred(r)"
                  >Mark transferred</button>
                }
              </td>
              <td>
                <button class="btn sm ghost" type="button" (click)="toggle(r.id)">
                  {{ expandedId() === r.id ? 'Close' : 'Details' }}
                </button>
              </td>
            </tr>
            @if (expandedId() === r.id) {
              <tr class="expand-row">
                <td colspan="14">
                  <div class="expand-panel">
                    <dl class="money-split">
                      <div><dt>Subscription plan</dt><dd>{{ r.subscriptionPlan }}</dd></div>
                      <div><dt>Subscription status</dt><dd>{{ r.subscriptionStatus }}</dd></div>
                      <div>
                        <dt>Subscription period</dt>
                        <dd>
                          {{ r.subscriptionStartDate | date:'mediumDate' : 'UTC' }}
                          → {{ r.subscriptionEndDate | date:'mediumDate' : 'UTC' }}
                        </dd>
                      </div>
                      <div><dt>Subscription created</dt><dd>{{ r.subscriptionCreatedAt | date:'medium' }}</dd></div>
                      <div><dt>Athlete paid</dt><dd>{{ money(r.grossAmount) }}</dd></div>
                      <div><dt>Platform fee</dt><dd>{{ money(r.platformFee) }}</dd></div>
                      <div><dt>Coach net (whole plan)</dt><dd>{{ money(r.coachNetAmount) }}</dd></div>
                      <div><dt>Weekly rate</dt><dd>{{ money(r.weeklyRate) }}</dd></div>
                      <div><dt>Share paid for this week</dt><dd>{{ r.payoutPercentage ?? 0 }}% · {{ money(r.paidAmount) }}</dd></div>
                      <div><dt>Coach withheld</dt><dd>{{ money(r.withheldAmount) }}</dd></div>
                      <div><dt>App fee on withheld</dt><dd>{{ money(r.withheldPlatformFee) }}</dd></div>
                      <div><dt>For athlete</dt><dd>{{ money(r.athleteAmount) }}</dd></div>
                    </dl>
                  </div>
                </td>
              </tr>
            }
          }
        </tbody>
      </table>
      @if (!list.items().length && !list.loading() && !list.error()) {
        <p class="muted pad">No withheld earnings for this filter.</p>
      }
    </div>
    @if (list.loading()) { <p class="muted list-status">{{ list.items().length ? 'Loading more…' : 'Loading…' }}</p> }
    @if (list.error() && list.items().length) {
      <div class="list-status"><button class="btn sm ghost" type="button" (click)="list.loadMore()">Retry</button></div>
    }
    @if (!list.hasMore() && list.items().length) { <p class="muted list-status">Showing all {{ list.total() }} weeks</p> }
    <app-scroll-sentinel [disabled]="list.loading() || !list.hasMore() || !!list.error()" (reached)="list.loadMore()" />
  `,
})
export class WithheldEarningsComponent implements OnInit {
  private api = inject(ApiService);
  money = money;
  reason = '';
  from = '';
  to = '';
  summary = signal<Summary | null>(null);
  expandedId = signal<string | null>(null);
  actingId = signal<string | null>(null);
  actionError = signal('');

  readonly list = new PagedList<WithheldRow>(
    (page) => {
      const params = new URLSearchParams({ page: String(page), limit: '20' });
      if (this.reason) params.set('reason', this.reason);
      if (this.from) params.set('from', this.from);
      if (this.to) params.set('to', this.to);
      return this.api
        .get<{ data?: WithheldRow[]; summary?: Summary; pagination?: Pagination }>(
          `/api/admin/payouts/withheld?${params.toString()}`
        )
        .pipe(
          map((r) => {
            this.summary.set(r.summary ?? null);
            return {
              items: r.data || [],
              totalPages: r.pagination?.totalPages || 1,
              total: r.pagination?.total || r.data?.length || 0,
            };
          })
        );
    },
    (r) => r.id
  );

  markTransferred(r: WithheldRow) {
    const reference = prompt(
      `Mark ${money(r.athleteAmount)} as transferred to ${r.athlete?.name || 'the athlete'}?\nThis cannot be undone. Transfer reference (optional):`,
      ''
    );
    if (reference === null) return;

    this.actingId.set(r.id);
    this.actionError.set('');
    this.api
      .post('/api/admin/athlete-transfers', { type: 'withheld', subscriptionId: r.subscriptionId, weekIndex: r.weekIndex, reference })
      .subscribe({
        next: () => {
          this.actingId.set(null);
          this.list.reset();
        },
        error: (err: Error) => {
          this.actingId.set(null);
          this.actionError.set(err.message || 'Could not save the transfer');
        },
      });
  }

  ngOnInit() {
    this.list.reset();
  }

  private reload() {
    this.expandedId.set(null);
    this.list.reset();
  }

  onReason(e: Event) {
    this.reason = (e.target as HTMLSelectElement).value;
    this.reload();
  }

  onFrom(e: Event) {
    this.from = (e.target as HTMLInputElement).value;
    this.reload();
  }

  onTo(e: Event) {
    this.to = (e.target as HTMLInputElement).value;
    this.reload();
  }

  toggle(id: string) {
    this.expandedId.set(this.expandedId() === id ? null : id);
  }
}
