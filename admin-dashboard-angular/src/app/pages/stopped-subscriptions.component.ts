import { DatePipe } from '@angular/common';
import { Component, inject, OnInit, signal } from '@angular/core';
import { map } from 'rxjs';
import { ApiService } from '../core/api.service';
import { PagedList } from '../core/paged-list';
import { ScrollSentinelComponent } from '../core/scroll-sentinel.component';
import { money } from '../core/money';

type Person = { name?: string; email?: string | null; phoneNumber?: string | null };

type Transfer = { amount: number; reference?: string | null; transferredAt?: string };

type StoppedRow = {
  subscriptionId: string;
  subscriptionPlan?: string;
  startDate?: string;
  endDate?: string;
  amount?: number;
  athlete?: Person;
  coach?: Person;
  stopDate?: string;
  reason?: string;
  totalWeeks?: number;
  refundedWeeks?: number;
  refundAmount?: number;
  refundPlatformFee?: number;
  refundCoachShare?: number;
  isScheduled?: boolean;
  transfer?: Transfer | null;
};

type Summary = {
  totalRefund?: number;
  fromCoachShare?: number;
  fromPlatformFee?: number;
  count?: number;
  totalTransferred?: number;
  totalPending?: number;
};

type Pagination = { page: number; totalPages: number; total: number };

@Component({
  selector: 'app-stopped-subscriptions',
  imports: [DatePipe, ScrollSentinelComponent],
  styles: `
    .filters { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: end; margin: 0.75rem 0; }
    .filters label { display: grid; gap: 0.2rem; font-size: 0.8rem; color: var(--muted); }
    .kpi.warn .num { color: var(--warning); }
    .amount-refund { color: var(--danger); font-weight: 600; }
    .reason { max-width: 240px; white-space: pre-wrap; }
    .stop-status {
      display: inline-block;
      border: 1px solid var(--warning);
      border-radius: 999px;
      padding: 0.1rem 0.55rem;
      color: var(--warning);
      font-weight: 600;
      white-space: nowrap;
    }
  `,
  template: `
    <h1>Athlete refunds</h1>
    <p class="muted">
      Subscriptions stopped by an admin and the money owed back to each athlete for the weeks that
      were cancelled. It is not counted in "App earnings" or in coach earnings.
    </p>

    @if (actionError()) { <p class="err">{{ actionError() }}</p> }
    @if (list.error()) { <p class="err">{{ list.error() }}</p> }

    <div class="kpis">
      <div class="card kpi warn">
        <div class="label">Still to transfer</div>
        <div class="num sm">{{ money(summary()?.totalPending) }}</div>
        <div class="muted">{{ summary()?.count ?? 0 }} subscription(s)</div>
        <div class="muted">
          total {{ money(summary()?.totalRefund) }} · transferred {{ money(summary()?.totalTransferred) }}
        </div>
      </div>
      <div class="card kpi">
        <div class="label">From coach share</div>
        <div class="num sm">{{ money(summary()?.fromCoachShare) }}</div>
      </div>
      <div class="card kpi">
        <div class="label">From platform fee</div>
        <div class="num sm">{{ money(summary()?.fromPlatformFee) }}</div>
      </div>
    </div>

    <div class="filters">
      <label>
        Stopped from
        <input type="date" [value]="from" (change)="onFrom($event)" />
      </label>
      <label>
        Stopped to
        <input type="date" [value]="to" (change)="onTo($event)" />
      </label>
    </div>

    <div class="card table-wrap">
      <table>
        <thead>
          <tr>
            <th>Stop date</th>
            <th>Athlete</th>
            <th>Coach</th>
            <th>Plan</th>
            <th>Athlete paid</th>
            <th>Cancelled weeks</th>
            <th>Owed to athlete</th>
            <th>Reason</th>
            <th>State</th>
            <th>Transfer</th>
          </tr>
        </thead>
        <tbody>
          @for (r of list.items(); track r.subscriptionId) {
            <tr>
              <td>{{ r.stopDate | date:'mediumDate' : 'UTC' }}</td>
              <td>
                <div>{{ r.athlete?.name || '—' }}</div>
                <div class="muted">{{ r.athlete?.email }}</div>
                <div class="muted">{{ r.athlete?.phoneNumber }}</div>
              </td>
              <td>
                <div>{{ r.coach?.name || '—' }}</div>
                <div class="muted">{{ r.coach?.email }}</div>
              </td>
              <td>
                {{ r.subscriptionPlan }}
                <div class="muted">
                  {{ r.startDate | date:'MMM d' : 'UTC' }} → {{ r.endDate | date:'MMM d, y' : 'UTC' }}
                </div>
              </td>
              <td>{{ money(r.amount) }}</td>
              <td>{{ r.refundedWeeks }}/{{ r.totalWeeks }}</td>
              <td>
                <div class="amount-refund">{{ money(r.refundAmount) }}</div>
                <div class="muted">coach {{ money(r.refundCoachShare) }}</div>
                <div class="muted">platform {{ money(r.refundPlatformFee) }}</div>
              </td>
              <td class="reason">{{ r.reason }}</td>
              <td>
                @if (r.isScheduled) {
                  <span class="stop-status">Active · stops {{ r.stopDate | date:'MMM d' : 'UTC' }}</span>
                } @else {
                  Stopped
                }
              </td>
              <td>
                @if (r.transfer; as t) {
                  <span class="ok">Transferred {{ money(t.amount) }}</span>
                  <div class="muted">{{ t.transferredAt | date:'mediumDate' }}</div>
                  <div class="muted">{{ t.reference }}</div>
                } @else {
                  <button
                    class="btn sm"
                    type="button"
                    [disabled]="actingId() === r.subscriptionId"
                    (click)="markTransferred(r)"
                  >Mark transferred</button>
                }
              </td>
            </tr>
          }
        </tbody>
      </table>
      @if (!list.items().length && !list.loading() && !list.error()) {
        <p class="muted pad">No stopped subscriptions for this filter.</p>
      }
    </div>
    @if (list.loading()) { <p class="muted list-status">{{ list.items().length ? 'Loading more…' : 'Loading…' }}</p> }
    @if (list.error() && list.items().length) {
      <div class="list-status"><button class="btn sm ghost" type="button" (click)="list.loadMore()">Retry</button></div>
    }
    @if (!list.hasMore() && list.items().length) { <p class="muted list-status">Showing all {{ list.total() }} subscriptions</p> }
    <app-scroll-sentinel [disabled]="list.loading() || !list.hasMore() || !!list.error()" (reached)="list.loadMore()" />
  `,
})
export class StoppedSubscriptionsComponent implements OnInit {
  private api = inject(ApiService);
  money = money;
  from = '';
  to = '';
  summary = signal<Summary | null>(null);
  actingId = signal<string | null>(null);
  actionError = signal('');

  readonly list = new PagedList<StoppedRow>(
    (page) => {
      const params = new URLSearchParams({ page: String(page), limit: '20' });
      if (this.from) params.set('from', this.from);
      if (this.to) params.set('to', this.to);
      return this.api
        .get<{ data?: StoppedRow[]; summary?: Summary; pagination?: Pagination }>(
          `/api/admin/subscriptions/stopped?${params.toString()}`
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
    (r) => r.subscriptionId
  );

  markTransferred(r: StoppedRow) {
    const reference = prompt(
      `Mark ${money(r.refundAmount)} as transferred to ${r.athlete?.name || 'the athlete'}?\nThis cannot be undone. Transfer reference (optional):`,
      ''
    );
    if (reference === null) return;

    this.actingId.set(r.subscriptionId);
    this.actionError.set('');
    this.api
      .post('/api/admin/athlete-transfers', { type: 'stop', subscriptionId: r.subscriptionId, reference })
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

  onFrom(e: Event) {
    this.from = (e.target as HTMLInputElement).value;
    this.list.reset();
  }

  onTo(e: Event) {
    this.to = (e.target as HTMLInputElement).value;
    this.list.reset();
  }
}
