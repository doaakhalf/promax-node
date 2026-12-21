import { DatePipe } from '@angular/common';
import { Component, computed, inject, OnInit, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { money } from '../core/money';

type Person = { id?: string; name?: string };

type LiveSession = {
  id: string;
  packageId: string;
  coach?: Person;
  athlete?: Person;
  startAt: string;
  endAt: string;
  status: string;
  settlement?: string | null;
  coachJoinedAt?: string | null;
  athleteJoinedAt?: string | null;
  coachMinutes?: number;
  athleteMinutes?: number;
  captureAttempts?: number;
  pricePerSession?: number;
  coachNetPerSession?: number;
  coachAmount?: number | null;
  workoutsCount?: number;
  payoutId?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  cancelledHoursBefore?: number | null;
  restoredAt?: string | null;
};

type LivePackage = {
  id: string;
  coach?: Person;
  athlete?: Person;
  sessions: number;
  remaining: number;
  amount: number;
  creditApplied?: number;
  pricePerSession?: number;
  paymentStatus?: string;
  paymentImage?: string | null;
  status: string;
  startDate?: string | null;
  bookableUntil?: string | null;
  coachCancelCount?: number;
  frozenNow?: boolean;
  freezes?: { startAt: string; endAt: string; returnedSessions: number }[];
  createdAt?: string;
};

type SetDetail = {
  durationType?: string | null;
  durationValue?: number | null;
  sets?: number | null;
  reps?: number | null;
  restSeconds?: number | null;
  weight?: number | null;
  weightType?: string | null;
};

type SessionWorkout = {
  name?: string;
  description?: string | null;
  instructions?: string | null;
  exercises?: {
    exercise?: { nameEn?: string | null; nameAr?: string | null };
    notes?: string | null;
    sets?: { setDetails?: SetDetail[] }[];
  }[];
};

type ReportParty = {
  joinedAt: string | null;
  joinedMinutesAfterStart: number | null;
  minutes: number;
  requiredMinutes: number;
  metRequirement: boolean;
  stillInRoom: boolean;
};

type CallReport = {
  roomId: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  coach: ReportParty;
  athlete: ReportParty;
  provider: {
    provider: string;
    startedAt: string | null;
    endedAt: string | null;
    durationSeconds: number | null;
  } | null;
  captureAttempts: { who: string; name: string | null; userId: string; at: string; type: string }[];
  outcome: {
    status: string;
    text: string;
    settlement: string | null;
    coachAmount: number | null;
    settledAt: string | null;
  };
};

type SessionDetail = { workouts: SessionWorkout[]; coachNotes: string | null; report: CallReport | null };

type LiveCoach = {
  id: string;
  name: string;
  enabled: boolean;
  suspended: boolean;
  hourlyPrice?: number | null;
  athletePricePerSession?: number;
  openSlots: number;
  bookedSlots: number;
  nextOpenAt?: string | null;
  cancelCount: number;
  noShowCount: number;
  warningCount: number;
};

type CoachSlot = {
  id: string;
  startAt: string;
  endAt: string;
  status: 'open' | 'booked';
  athlete?: { name?: string } | null;
};

type SlotDay = { day: string; slots: CoachSlot[] };

const STATUS_LABELS: Record<string, string> = {
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled_by_athlete: 'Cancelled by athlete',
  cancelled_by_coach: 'Cancelled by coach',
  cancelled_by_admin: 'Cancelled by admin',
  cancelled_by_freeze: 'Cancelled (athlete froze package)',
  no_show_athlete: 'Athlete no-show',
  no_show_coach: 'Coach no-show',
  no_show_both: 'Nobody came',
};

const SETTLEMENT_LABELS: Record<string, string> = {
  to_athlete: 'Credit back to athlete',
  to_coach: 'Coach earns it',
  split: 'Late cancel: coach 75% of his share, app 25%',
  to_platform: 'Platform keeps it',
};

@Component({
  selector: 'app-live-sessions',
  imports: [DatePipe],
  styles: `
    .tabs { display: flex; gap: 0.5rem; margin: 0.75rem 0; flex-wrap: wrap; }
    .tabs .btn.active { outline: 2px solid var(--accent); }
    .filters { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: end; margin: 0.75rem 0; }
    .filters label { display: grid; gap: 0.2rem; font-size: 0.8rem; color: var(--muted); }
    .chip { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.75rem;
      border: 1px solid var(--line); white-space: nowrap; }
    .chip.ok { color: var(--success, #1a8f4d); border-color: currentColor; }
    .chip.warn { color: var(--warning); border-color: currentColor; }
    .chip.bad { color: var(--danger); border-color: currentColor; }
    .actions { display: flex; gap: 0.35rem; flex-wrap: wrap; }
    tr.expand-row > td { padding: 0; background: color-mix(in srgb, var(--accent) 6%, var(--panel)); }
    .expand-panel { margin: 0.5rem; padding: 0.85rem; border: 1px solid var(--line); border-radius: 10px;
      background: var(--panel); display: grid; gap: 0.6rem; }
    .expand-panel h4 { margin: 0; }
    .expand-panel ul { margin: 0.25rem 0 0; padding-left: 1.1rem; }
    .slot-row { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.3rem; }
    .slot { padding: 0.2rem 0.55rem; border-radius: 8px; font-size: 0.8rem; border: 1px solid var(--line); }
    .slot.open { color: var(--success, #1a8f4d); border-color: currentColor; }
    .slot.booked { color: var(--warning); border-color: currentColor; }
    .proof-thumb { width: 44px; height: 44px; object-fit: cover; border-radius: 6px; }
  `,
  template: `
    <h1>Live sessions</h1>
    <p class="muted">
      Online video sessions: what athletes booked, what happened in each one, and who the credit went
      to. Packages wait here for payment confirmation.
    </p>

    @if (error()) { <p class="err">{{ error() }}</p> }

    <div class="kpis">
      <div class="card kpi">
        <div class="label">Upcoming</div>
        <div class="num sm">{{ counts().upcoming }}</div>
      </div>
      <div class="card kpi">
        <div class="label">Completed</div>
        <div class="num sm">{{ counts().completed }}</div>
      </div>
      <div class="card kpi">
        <div class="label">No-shows</div>
        <div class="num sm">{{ counts().noShow }}</div>
      </div>
      <div class="card kpi">
        <div class="label">Cancelled</div>
        <div class="num sm">{{ counts().cancelled }}</div>
      </div>
      <div class="card kpi">
        <div class="label">Packages awaiting payment</div>
        <div class="num sm">{{ pendingPackages() }}</div>
      </div>
    </div>

    <div class="tabs">
      <button type="button" class="btn ghost" [class.active]="tab() === 'sessions'" (click)="tab.set('sessions')">
        Sessions ({{ sessions().length }})
      </button>
      <button type="button" class="btn ghost" [class.active]="tab() === 'packages'" (click)="tab.set('packages')">
        Packages ({{ packages().length }})
      </button>
      <button type="button" class="btn ghost" [class.active]="tab() === 'coaches'" (click)="tab.set('coaches')">
        Coaches &amp; availability ({{ coaches().length }})
      </button>
      <button type="button" class="btn ghost" (click)="reload()" [disabled]="loading()">Refresh</button>
    </div>

    @if (tab() === 'sessions') {
      <div class="filters">
        <label>
          Status
          <select (change)="statusFilter.set($any($event.target).value)">
            <option value="">all</option>
            @for (s of statusKeys; track s) {
              <option [value]="s">{{ statusLabel(s) }}</option>
            }
          </select>
        </label>
        <label>
          Search (coach / athlete)
          <input type="search" placeholder="name" (input)="search.set($any($event.target).value)" />
        </label>
      </div>

      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Coach</th>
              <th>Athlete</th>
              <th>Status</th>
              <th>Credit went to</th>
              <th>Attendance (min)</th>
              <th>Coach earns</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            @for (s of filteredSessions(); track s.id) {
              <tr>
                <td>{{ s.startAt | date: 'medium' }}</td>
                <td>{{ s.coach?.name }}</td>
                <td>{{ s.athlete?.name }}</td>
                <td>
                  <span class="chip" [class.ok]="s.status === 'completed'"
                    [class.warn]="s.status === 'scheduled' || s.status === 'in_progress'"
                    [class.bad]="s.status.startsWith('no_show') || s.status.startsWith('cancelled')">
                    {{ statusLabel(s.status) }}
                  </span>
                  @if (s.cancelledAt) {
                    <div class="muted">
                      Cancelled {{ s.cancelledAt | date: 'MMM d, h:mm a' }}
                      @if (s.cancelledHoursBefore !== null && s.cancelledHoursBefore !== undefined) {
                        · {{ s.cancelledHoursBefore }}h before the session
                      }
                    </div>
                    @if (s.cancelReason) { <div class="muted">Reason: {{ s.cancelReason }}</div> }
                  }
                  @if (s.captureAttempts) {
                    <span class="chip bad" title="Screenshot / recording attempts">
                      capture ×{{ s.captureAttempts }}
                    </span>
                  }
                </td>
                <td>
                  {{ s.settlement ? settlementLabel(s.settlement) : '—' }}
                  @if (s.restoredAt) {
                    <div class="muted">restored by admin · {{ s.restoredAt | date: 'MMM d, h:mm a' }}</div>
                  }
                </td>
                <td>
                  coach {{ round(s.coachMinutes) }} · athlete {{ round(s.athleteMinutes) }}
                  <div>
                    <span class="chip" [class.ok]="s.coachJoinedAt" [class.warn]="!s.coachJoinedAt"
                      title="Coach entered the call">
                      Coach {{ s.coachJoinedAt ? 'entered ' + (s.coachJoinedAt | date: 'h:mm:ss a') : 'not entered' }}
                    </span>
                  </div>
                  <div>
                    <span class="chip" [class.ok]="s.athleteJoinedAt" [class.warn]="!s.athleteJoinedAt"
                      title="Athlete entered the call">
                      Athlete {{ s.athleteJoinedAt ? 'entered ' + (s.athleteJoinedAt | date: 'h:mm:ss a') : 'not entered' }}
                    </span>
                  </div>
                </td>
                <td>{{ s.settlement === 'to_coach' || s.settlement === 'split' ? money(s.coachAmount ?? s.coachNetPerSession) : '—' }}</td>
                <td>
                  <div class="actions">
                    @if (s.status === 'scheduled') {
                      <button type="button" class="btn sm danger" [disabled]="acting() === s.id" (click)="cancelSession(s)">
                        Cancel
                      </button>
                    }
                    @if ((s.settlement === 'to_coach' || s.settlement === 'to_platform' || s.settlement === 'split') && !s.payoutId) {
                      <button type="button" class="btn sm warning" [disabled]="acting() === s.id" (click)="restore(s)">
                        Restore credit
                      </button>
                    }
                    @if (s.payoutId) { <span class="muted">paid out</span> }
                    <button type="button" class="btn sm ghost" (click)="toggleDetail(s)">
                      {{ expandedId() === s.id ? 'Hide' : 'Details' }}
                      @if (s.workoutsCount) { ({{ s.workoutsCount }} workout) }
                    </button>
                  </div>
                </td>
              </tr>
              @if (expandedId() === s.id) {
                <tr class="expand-row">
                  <td colspan="8">
                    <div class="expand-panel">
                      @if (detailLoading()) {
                        <span class="muted">Loading…</span>
                      }
                      @if (!detailLoading() && detail(); as d) {
                        @if (d.report; as r) {
                          <div>
                            <h4>Call report</h4>
                            <table>
                              <thead>
                                <tr><th></th><th>Joined</th><th>Time in call</th><th>Needed</th><th>Result</th></tr>
                              </thead>
                              <tbody>
                                @for (p of [{ n: 'Coach', v: r.coach }, { n: 'Athlete', v: r.athlete }]; track p.n) {
                                  <tr>
                                    <td><strong>{{ p.n }}</strong></td>
                                    <td>
                                      @if (p.v.joinedAt) {
                                        {{ p.v.joinedAt | date: 'h:mm:ss a' }}
                                        <span class="muted">
                                          ({{ lateText(p.v.joinedMinutesAfterStart) }})
                                        </span>
                                      } @else { <span class="muted">Never joined</span> }
                                    </td>
                                    <td>{{ p.v.minutes }} min @if (p.v.stillInRoom) { <span class="muted">· still in the room</span> }</td>
                                    <td>{{ p.v.requiredMinutes }} min</td>
                                    <td>{{ p.v.metRequirement ? 'Enough' : 'Not enough' }}</td>
                                  </tr>
                                }
                              </tbody>
                            </table>
                            <p>
                              <strong>Scheduled:</strong>
                              {{ r.scheduledStartAt | date: 'MMM d, h:mm a' }} – {{ r.scheduledEndAt | date: 'h:mm a' }}
                              @if (r.provider?.startedAt) {
                                <br /><strong>Room was open:</strong>
                                {{ r.provider?.startedAt | date: 'h:mm:ss a' }}
                                @if (r.provider?.endedAt) { – {{ r.provider?.endedAt | date: 'h:mm:ss a' }} }
                                @if (r.provider?.durationSeconds != null) {
                                  <span class="muted">({{ durationText(r.provider?.durationSeconds) }})</span>
                                }
                              }
                            </p>
                            <p>
                              <strong>Outcome:</strong> {{ r.outcome.text }}
                              @if (r.outcome.settlement) {
                                <br /><strong>Money:</strong> {{ r.outcome.settlement }}
                                @if (r.outcome.coachAmount != null) { · coach gets {{ r.outcome.coachAmount }} EGP }
                              }
                            </p>
                            @if (r.captureAttempts.length) {
                              <p class="muted">
                                Screenshot / recording attempts:
                                @for (a of r.captureAttempts; track $index) {
                                  <strong>{{ a.name || '—' }}</strong> ({{ a.who }}, {{ a.type }}, {{ a.at | date: 'h:mm:ss a' }})@if (!$last) {, }
                                }
                              </p>
                            } @else {
                              <p class="muted">No screenshot or recording attempts.</p>
                            }
                            <p class="muted">Room: {{ r.roomId }}</p>
                          </div>
                        }
                        <div>
                          <h4>Coach note</h4>
                          <p>{{ d.coachNotes || '—' }}</p>
                        </div>
                        <div>
                          <h4>Exercises for this session</h4>
                          @if (!d.workouts.length) {
                            <p class="muted">The coach has not added exercises to this session.</p>
                          }
                          @for (w of d.workouts; track $index) {
                            <div>
                              <strong>{{ w.name }}</strong>
                              @if (w.description) { <span class="muted"> · {{ w.description }}</span> }
                              @if (w.instructions) { <p class="muted">{{ w.instructions }}</p> }
                              <ul>
                                @for (e of w.exercises || []; track $index) {
                                  <li>
                                    {{ e.exercise?.nameEn || e.exercise?.nameAr }}
                                    @if (e.exercise?.nameAr && e.exercise?.nameEn) {
                                      <span class="muted">({{ e.exercise?.nameAr }})</span>
                                    }
                                    <span class="muted">{{ setsText(e) }}</span>
                                  </li>
                                }
                              </ul>
                            </div>
                          }
                        </div>
                      }
                    </div>
                  </td>
                </tr>
              }
            }
          </tbody>
        </table>
        @if (!filteredSessions().length && !loading()) { <p class="muted pad">No sessions.</p> }
      </div>
    }


    @if (tab() === 'coaches') {
      <p class="muted">
        Every coach who offers live sessions, and the hours they opened for booking. Open the row to
        see each day: green hours are open, orange hours are marked Booked with the athlete's name.
      </p>
      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Coach</th>
              <th>Hour price (coach / athlete)</th>
              <th>Open hours</th>
              <th>Booked hours</th>
              <th>Next free hour</th>
              <th>Cancels / no-shows / warnings</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            @for (c of coaches(); track c.id) {
              <tr>
                <td>{{ c.name }}</td>
                <td>{{ money(c.hourlyPrice) }} / {{ money(c.athletePricePerSession) }}</td>
                <td><span class="chip" [class.ok]="c.openSlots > 0" [class.warn]="c.openSlots === 0">{{ c.openSlots }}</span></td>
                <td>{{ c.bookedSlots }}</td>
                <td>{{ c.nextOpenAt ? (c.nextOpenAt | date: 'MMM d, h:mm a') : '—' }}</td>
                <td>{{ c.cancelCount }} / {{ c.noShowCount }} / {{ c.warningCount }}</td>
                <td>
                  @if (c.suspended) { <span class="chip bad">suspended</span> }
                  @else if (c.enabled) { <span class="chip ok">live on</span> }
                  @else { <span class="chip">off</span> }
                </td>
                <td>
                  <div class="actions">
                    <button type="button" class="btn sm ghost" (click)="toggleCoach(c)">
                      {{ expandedCoach() === c.id ? 'Hide hours' : 'Show hours' }}
                    </button>
                    <button type="button" class="btn sm" [class.danger]="!c.suspended" [disabled]="acting() === c.id"
                      (click)="setSuspended(c, !c.suspended)">
                      {{ c.suspended ? 'Unsuspend' : 'Suspend' }}
                    </button>
                  </div>
                </td>
              </tr>
              @if (expandedCoach() === c.id) {
                <tr class="expand-row">
                  <td colspan="8">
                    <div class="expand-panel">
                      @if (slotsLoading()) { <span class="muted">Loading…</span> }
                      @if (!slotsLoading() && !slotDays().length) {
                        <p class="muted">No upcoming hours. The coach has not published availability.</p>
                      }
                      @for (d of slotDays(); track d.day) {
                        <div>
                          <h4>{{ d.day | date: 'EEEE, MMM d' }}</h4>
                          <div class="slot-row">
                            @for (sl of d.slots; track sl.id) {
                              <span class="slot" [class.open]="sl.status === 'open'" [class.booked]="sl.status === 'booked'">
                                {{ sl.startAt | date: 'h:mm a' }} ·
                                @if (sl.status === 'booked') { <strong>Booked</strong> by {{ sl.athlete?.name || 'an athlete' }} }
                                @else { <strong>Open</strong> }
                              </span>
                            }
                          </div>
                        </div>
                      }
                    </div>
                  </td>
                </tr>
              }
            }
          </tbody>
        </table>
        @if (!coaches().length && !loading()) { <p class="muted pad">No coach has enabled live sessions yet.</p> }
      </div>
    }

    @if (tab() === 'packages') {
      <div class="filters">
        <label>
          Status
          <select (change)="packageStatus.set($any($event.target).value)">
            <option value="">all</option>
            @for (s of packageStatusKeys; track s) {
              <option [value]="s">{{ s }}</option>
            }
          </select>
        </label>
      </div>

      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Requested</th>
              <th>Coach</th>
              <th>Athlete</th>
              <th>Pack</th>
              <th>To pay</th>
              <th>Left</th>
              <th>Valid until</th>
              <th>Status</th>
              <th>Receipt</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            @for (p of filteredPackages(); track p.id) {
              <tr>
                <td>{{ p.createdAt | date: 'medium' }}</td>
                <td>{{ p.coach?.name }}</td>
                <td>{{ p.athlete?.name }}</td>
                <td>{{ p.sessions }} sessions</td>
                <td>
                  {{ money(p.amount) }}
                  @if (p.creditApplied) {
                    <div class="muted">credit used {{ money(p.creditApplied) }}</div>
                  }
                </td>
                <td>{{ p.remaining }} / {{ p.sessions }}</td>
                <td>{{ p.bookableUntil ? (p.bookableUntil | date: 'mediumDate') : '—' }}</td>
                <td>
                  <span class="chip" [class.ok]="p.status === 'active'" [class.warn]="p.status === 'pending'"
                    [class.bad]="p.status === 'rejected'">{{ p.status }}</span>
                  @for (f of p.freezes || []; track $index) {
                    <div class="muted">
                      <span class="chip warn">{{ p.frozenNow ? 'frozen now' : 'was frozen' }}</span>
                      {{ f.startAt | date: 'MMM d' }} → {{ f.endAt | date: 'MMM d' }}
                      @if (f.returnedSessions) { · {{ f.returnedSessions }} session(s) returned }
                    </div>
                  }
                  @if (p.coachCancelCount) {
                    <span class="chip warn">coach cancelled ×{{ p.coachCancelCount }}</span>
                  }
                </td>
                <td>
                  @if (img(p.paymentImage); as src) {
                    <a [href]="src" target="_blank"><img class="proof-thumb" [src]="src" alt="receipt" loading="lazy" /></a>
                  } @else { <span class="muted">—</span> }
                </td>
                <td>
                  @if (p.status === 'pending') {
                    <div class="actions">
                      <button type="button" class="btn sm" [disabled]="acting() === p.id" (click)="confirmPackage(p, 'active')">
                        Approve
                      </button>
                      <button type="button" class="btn sm danger" [disabled]="acting() === p.id" (click)="confirmPackage(p, 'rejected')">
                        Reject
                      </button>
                    </div>
                  }
                </td>
              </tr>
            }
          </tbody>
        </table>
        @if (!filteredPackages().length && !loading()) { <p class="muted pad">No packages.</p> }
      </div>
    }
  `,
})
export class LiveSessionsComponent implements OnInit {
  private api = inject(ApiService);
  money = money;

  readonly statusKeys = Object.keys(STATUS_LABELS);
  readonly packageStatusKeys = ['pending', 'active', 'exhausted', 'expired', 'rejected', 'converted'];

  tab = signal<'sessions' | 'packages' | 'coaches'>('sessions');
  coaches = signal<LiveCoach[]>([]);
  expandedCoach = signal<string | null>(null);
  slotDays = signal<SlotDay[]>([]);
  slotsLoading = signal(false);
  sessions = signal<LiveSession[]>([]);
  packages = signal<LivePackage[]>([]);
  loading = signal(false);
  error = signal('');
  acting = signal<string | null>(null);
  statusFilter = signal('');
  packageStatus = signal('');
  search = signal('');
  expandedId = signal<string | null>(null);
  detail = signal<SessionDetail | null>(null);
  detailLoading = signal(false);

  filteredSessions = computed(() => {
    const status = this.statusFilter();
    const q = this.search().trim().toLowerCase();
    return this.sessions().filter(
      (s) =>
        (!status || s.status === status) &&
        (!q || `${s.coach?.name || ''} ${s.athlete?.name || ''}`.toLowerCase().includes(q))
    );
  });

  filteredPackages = computed(() => {
    const status = this.packageStatus();
    return this.packages().filter((p) => !status || p.status === status);
  });

  pendingPackages = computed(() => this.packages().filter((p) => p.status === 'pending').length);

  counts = computed(() => {
    const list = this.sessions();
    return {
      upcoming: list.filter((s) => s.status === 'scheduled' || s.status === 'in_progress').length,
      completed: list.filter((s) => s.status === 'completed').length,
      noShow: list.filter((s) => s.status.startsWith('no_show')).length,
      cancelled: list.filter((s) => s.status.startsWith('cancelled')).length,
    };
  });

  ngOnInit() {
    this.reload();
  }

  reload() {
    this.loading.set(true);
    this.error.set('');
    this.api.get<{ sessions?: LiveSession[] }>('/api/admin/live/sessions').subscribe({
      next: (r) => this.sessions.set(r.sessions || []),
      error: (e) => {
        this.error.set(e.message);
        this.loading.set(false);
      },
    });
    this.api.get<{ coaches?: LiveCoach[] }>('/api/admin/live/coaches').subscribe({
      next: (r) => this.coaches.set(r.coaches || []),
      error: (e) => this.error.set(e.message),
    });
    this.api.get<{ packages?: LivePackage[] }>('/api/admin/live/packages').subscribe({
      next: (r) => {
        this.packages.set(r.packages || []);
        this.loading.set(false);
      },
      error: (e) => {
        this.error.set(e.message);
        this.loading.set(false);
      },
    });
  }

  toggleDetail(s: LiveSession) {
    if (this.expandedId() === s.id) {
      this.expandedId.set(null);
      return;
    }
    this.expandedId.set(s.id);
    this.detail.set(null);
    this.detailLoading.set(true);
    this.api
      .get<{ workouts?: SessionWorkout[]; coachNotes?: string | null; callReport?: CallReport }>(`/api/admin/live/sessions/${s.id}`)
      .subscribe({
        next: (r) => {
          if (this.expandedId() !== s.id) return;
          this.detail.set({ workouts: r.workouts || [], coachNotes: r.coachNotes ?? null, report: r.callReport ?? null });
          this.detailLoading.set(false);
        },
        error: (e) => {
          this.error.set(e.message);
          this.detailLoading.set(false);
        },
      });
  }

  lateText(m: number | null) {
    if (m == null) return '';
    const a = Math.abs(m);
    if (a < 0.5) return 'on time';
    return m > 0 ? `${a} min late` : `${a} min early`;
  }

  durationText(sec: number | null | undefined) {
    if (sec == null) return '';
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  }

  /** "4 x 10 · rest 90s · 40kg" for the first set detail of an exercise. */
  setsText(e: NonNullable<SessionWorkout['exercises']>[number]) {
    const d = e.sets?.[0]?.setDetails?.[0];
    if (!d) return '';
    const parts: string[] = [];
    if (d.sets || d.reps) parts.push(`${d.sets ?? '?'} x ${d.reps ?? '?'}`);
    else if (d.durationValue) parts.push(`${d.durationValue} ${d.durationType ?? ''}`.trim());
    if (d.restSeconds) parts.push(`rest ${d.restSeconds}s`);
    if (d.weight) parts.push(`${d.weight}kg`);
    return parts.length ? '· ' + parts.join(' · ') : '';
  }

  toggleCoach(c: LiveCoach) {
    if (this.expandedCoach() === c.id) {
      this.expandedCoach.set(null);
      return;
    }
    this.expandedCoach.set(c.id);
    this.slotDays.set([]);
    this.slotsLoading.set(true);
    this.api.get<{ slots?: CoachSlot[] }>(`/api/admin/live/coaches/${c.id}/availability`).subscribe({
      next: (r) => {
        if (this.expandedCoach() !== c.id) return;
        const days = new Map<string, CoachSlot[]>();
        for (const slot of r.slots || []) {
          const key = slot.startAt.slice(0, 10);
          days.set(key, [...(days.get(key) || []), slot]);
        }
        this.slotDays.set([...days].map(([day, slots]) => ({ day, slots })));
        this.slotsLoading.set(false);
      },
      error: (e) => {
        this.error.set(e.message);
        this.slotsLoading.set(false);
      },
    });
  }

  setSuspended(c: LiveCoach, suspended: boolean) {
    const text = suspended
      ? 'Suspend this coach from live sessions? Athletes will no longer see them.'
      : 'Allow this coach to appear in live sessions again?';
    if (!confirm(text)) return;
    this.run(c.id, this.api.put(`/api/admin/live/coaches/${c.id}/suspend`, { suspended }));
  }

  statusLabel(s: string) {
    return STATUS_LABELS[s] || s;
  }

  settlementLabel(s: string) {
    return SETTLEMENT_LABELS[s] || s;
  }

  round(n?: number) {
    return Math.round(n || 0);
  }

  img(path?: string | null) {
    return this.api.mediaUrl(path);
  }

  cancelSession(s: LiveSession) {
    if (!confirm('Cancel this session? The credit goes back to the athlete.')) return;
    this.run(s.id, this.api.post(`/api/admin/live/sessions/${s.id}/cancel`, {}));
  }

  restore(s: LiveSession) {
    if (!confirm('Give this credit back to the athlete?')) return;
    this.run(s.id, this.api.post(`/api/admin/live/sessions/${s.id}/restore-credit`, {}));
  }

  confirmPackage(p: LivePackage, status: 'active' | 'rejected') {
    let rejectionReason: string | undefined;
    if (status === 'rejected') {
      const reason = prompt('Reason for rejecting this package (optional):', '');
      if (reason === null) return;
      rejectionReason = reason || undefined;
    } else if (!confirm(`Approve this ${p.sessions}-session package?`)) {
      return;
    }
    this.run(p.id, this.api.put(`/api/admin/live/packages/${p.id}/confirm`, { status, rejectionReason }));
  }

  private run(id: string, request: ReturnType<ApiService['post']>) {
    this.acting.set(id);
    this.error.set('');
    request.subscribe({
      next: () => {
        this.acting.set(null);
        this.reload();
      },
      error: (e) => {
        this.acting.set(null);
        this.error.set(e.message);
      },
    });
  }
}
