import { Component, EventEmitter, inject, Input, OnInit, Output, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { ApiService } from '../core/api.service';
import { money } from '../core/money';

type Quote = {
  totalWeeks: number;
  coachWeeks: number;
  refundedWeeks: number;
  amount: number;
  refundAmount: number;
  refundPlatformFee: number;
  refundCoachShare: number;
};

const today = () => {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${m}-${d}`;
};

@Component({
  selector: 'app-stop-subscription-dialog',
  styles: `
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 40;
      display: grid;
      place-items: center;
      padding: 1rem;
      background: rgba(0, 0, 0, 0.55);
    }
    .dialog { width: min(440px, 100%); max-height: 90vh; overflow: auto; padding: 1.1rem 1.2rem 1.25rem; }
    h2 { margin: 0 0 0.35rem; }
    .fields { display: grid; gap: 0.75rem; margin: 1rem 0; }
    .fields label { display: grid; gap: 0.3rem; font-size: 0.85rem; }
    .quote { border: 1px solid var(--line); border-radius: 8px; padding: 0.6rem 0.75rem; font-size: 0.85rem; }
    .refund { font-size: 1.1rem; font-weight: 600; }
    .actions { display: flex; gap: 0.5rem; justify-content: flex-end; }
  `,
  template: `
    <div class="backdrop" (click)="close()">
      <div class="card dialog" role="dialog" aria-modal="true" (click)="$event.stopPropagation()">
        <h2>Stop subscription</h2>
        <p class="muted">
          {{ athleteName || 'Trainee' }}. This ends the subscription for good. Weeks not finished
          before the stop date go back to the athlete in full. The coach is notified (without the
          reason).
        </p>
        <div class="fields">
          <label>
            Stop from (first day without service)
            <input type="date" [value]="stopDate()" (change)="onDate($event)" />
          </label>
          <label>
            Reason (admins only)
            <textarea rows="3" [value]="reason()" (input)="onReason($event)"></textarea>
          </label>
          @if (loading()) { <p class="muted">Calculating…</p> }
          @if (quote(); as q) {
            <div class="quote">
              <div class="refund">Owed to athlete: {{ money(q.refundAmount) }}</div>
              <div class="muted">
                from coach share {{ money(q.refundCoachShare) }} + platform fee {{ money(q.refundPlatformFee) }}
              </div>
              <div class="muted">
                {{ q.refundedWeeks }} of {{ q.totalWeeks }} week(s) cancelled ·
                {{ q.coachWeeks }} week(s) stay with the coach · paid {{ money(q.amount) }}
              </div>
            </div>
          }
        </div>
        @if (error()) { <p class="err">{{ error() }}</p> }
        <div class="actions">
          <button class="btn sm ghost" type="button" [disabled]="saving()" (click)="close()">Cancel</button>
          <button
            class="btn sm"
            type="button"
            [disabled]="!quote() || !reason().trim() || saving()"
            (click)="confirm()"
          >Confirm stop</button>
        </div>
      </div>
    </div>
  `,
})
export class StopSubscriptionDialogComponent implements OnInit {
  private api = inject(ApiService);
  private preview?: Subscription;
  money = money;

  @Input({ required: true }) subscriptionId = '';
  @Input() athleteName?: string;
  @Output() closed = new EventEmitter<void>();
  @Output() stopped = new EventEmitter<string>();

  stopDate = signal(today());
  reason = signal('');
  quote = signal<Quote | null>(null);
  loading = signal(false);
  saving = signal(false);
  error = signal('');

  ngOnInit() {
    this.loadQuote();
  }

  onDate(event: Event) {
    this.stopDate.set((event.target as HTMLInputElement).value);
    this.loadQuote();
  }

  onReason(event: Event) {
    this.reason.set((event.target as HTMLTextAreaElement).value);
  }

  private loadQuote() {
    this.preview?.unsubscribe();
    this.quote.set(null);
    this.error.set('');
    if (!this.stopDate()) return;
    this.loading.set(true);
    this.preview = this.api
      .get<{ data: Quote }>(
        `/api/admin/subscriptions/${this.subscriptionId}/stop-preview?stopDate=${this.stopDate()}`
      )
      .subscribe({
        next: (r) => {
          this.quote.set(r.data);
          this.loading.set(false);
        },
        error: (err: Error) => {
          this.error.set(err.message || 'Could not calculate');
          this.loading.set(false);
        },
      });
  }

  close() {
    if (!this.saving()) this.closed.emit();
  }

  confirm() {
    this.saving.set(true);
    this.error.set('');
    this.api
      .post<{ message?: string }>(`/api/admin/subscriptions/${this.subscriptionId}/stop`, {
        stopDate: this.stopDate(),
        reason: this.reason().trim(),
      })
      .subscribe({
        next: (r) => this.stopped.emit(r.message || 'Subscription stopped'),
        error: (err: Error) => {
          this.error.set(err.message || 'Stop failed');
          this.saving.set(false);
        },
      });
  }
}
