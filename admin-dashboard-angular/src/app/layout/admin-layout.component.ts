import { Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService } from '../core/auth.service';

@Component({
  selector: 'app-admin-layout',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  template: `
    <div class="shell">
      <aside class="side" [class.open]="menuOpen">
        <div class="side-top">
          <div class="brand">Trainify Admin</div>
          <button class="menu-btn btn ghost" type="button" (click)="menuOpen = !menuOpen">
            {{ menuOpen ? 'Close' : 'Menu' }}
          </button>
        </div>
        <nav (click)="menuOpen = false">
          <a routerLink="/" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: true }">Overview</a>
          <a routerLink="/coaches" routerLinkActive="active">Coaches</a>
          <a routerLink="/profile-reviews" routerLinkActive="active">Profile reviews</a>
          <a routerLink="/intro-videos" routerLinkActive="active">Intro videos</a>
          <a routerLink="/athletes" routerLinkActive="active">Athletes</a>
          <a routerLink="/weight-trackers" routerLinkActive="active">Weight trackers</a>
          <a routerLink="/payments" routerLinkActive="active">Payments</a>
          <a routerLink="/subscriptions" routerLinkActive="active">Subscriptions</a>
          <a routerLink="/packages" routerLinkActive="active">Packages</a>
          <a routerLink="/active-subscriptions" routerLinkActive="active">Active subscriptions</a>
          <a routerLink="/live-sessions" routerLinkActive="active">Live sessions</a>
          <a routerLink="/payouts" routerLinkActive="active">Payouts</a>
          <a routerLink="/payout-batches" routerLinkActive="active">Payout batches</a>
          <a routerLink="/withheld-earnings" routerLinkActive="active">Withheld earnings</a>
          <a routerLink="/athlete-refunds" routerLinkActive="active">Athlete refunds</a>
          <a routerLink="/audit-logs" routerLinkActive="active">Audit logs</a>
          <a routerLink="/settings" routerLinkActive="active">Settings</a>
          <a routerLink="/notifications" routerLinkActive="active">Notifications</a>
          <a routerLink="/chat" routerLinkActive="active">Chat</a>
          <a routerLink="/conversations" routerLinkActive="active">Conversations</a>
          <a routerLink="/gallery" routerLinkActive="active">Gallery</a>
          <a routerLink="/exercises" routerLinkActive="active">Exercises</a>
          <a routerLink="/nutrition-library" routerLinkActive="active">Nutrition library</a>
          <a routerLink="/feedback" routerLinkActive="active">Complaints & suggestions</a>
          <a routerLink="/ratings" routerLinkActive="active">Coach ratings</a>
        </nav>
      </aside>
      <div class="main">
        <header class="top">
          <span>{{ auth.user()?.name || auth.user()?.email }}</span>
          <button class="btn ghost" type="button" (click)="auth.logout()">Logout</button>
        </header>
        <div class="content"><router-outlet /></div>
      </div>
    </div>
  `,
})
export class AdminLayoutComponent {
  auth = inject(AuthService);
  menuOpen = false;
}
