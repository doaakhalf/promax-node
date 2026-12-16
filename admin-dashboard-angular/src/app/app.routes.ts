import { Routes } from '@angular/router';
import { authGuard, guestGuard } from './core/auth.guard';

export const routes: Routes = [
  {
    path: 'login',
    canActivate: [guestGuard],
    loadComponent: () =>
      import('./pages/login.component').then((m) => m.LoginComponent),
  },
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () =>
      import('./layout/admin-layout.component').then((m) => m.AdminLayoutComponent),
    children: [
      {
        path: '',
        loadComponent: () =>
          import('./pages/overview.component').then((m) => m.OverviewComponent),
      },
      {
        path: 'coaches',
        loadComponent: () =>
          import('./pages/coaches.component').then((m) => m.CoachesComponent),
      },
      {
        path: 'profile-reviews',
        loadComponent: () =>
          import('./pages/profile-reviews.component').then((m) => m.ProfileReviewsComponent),
      },
      {
        path: 'intro-videos',
        loadComponent: () =>
          import('./pages/intro-videos.component').then((m) => m.IntroVideosComponent),
      },
      {
        path: 'athletes',
        loadComponent: () =>
          import('./pages/athletes.component').then((m) => m.AthletesComponent),
      },
      {
        path: 'weight-trackers',
        loadComponent: () =>
          import('./pages/weight-trackers.component').then(
            (m) => m.WeightTrackersComponent
          ),
      },
      {
        path: 'payments',
        loadComponent: () =>
          import('./pages/payments.component').then((m) => m.PaymentsComponent),
      },
      {
        path: 'packages',
        loadComponent: () =>
          import('./pages/packages.component').then((m) => m.PackagesComponent),
      },
      {
        path: 'subscriptions',
        loadComponent: () =>
          import('./pages/subscriptions-list.component').then((m) => m.SubscriptionsListComponent),
      },
      {
        path: 'active-subscriptions',
        loadComponent: () =>
          import('./pages/active-subscriptions.component').then(
            (m) => m.ActiveSubscriptionsComponent
          ),
      },
      {
        path: 'subscriptions/:coachId',
        loadComponent: () =>
          import('./pages/subscription-coach.component').then((m) => m.SubscriptionCoachComponent),
      },
      {
        path: 'subscriptions/:coachId/athletes/:athleteId',
        loadComponent: () =>
          import('./pages/subscription-program.component').then(
            (m) => m.SubscriptionProgramComponent
          ),
      },
      {
        path: 'live-sessions',
        loadComponent: () =>
          import('./pages/live-sessions.component').then((m) => m.LiveSessionsComponent),
      },
      {
        path: 'payouts',
        loadComponent: () =>
          import('./pages/payouts.component').then((m) => m.PayoutsComponent),
      },
      {
        path: 'payout-batches',
        loadComponent: () =>
          import('./pages/payout-batches.component').then(
            (m) => m.PayoutBatchesComponent
          ),
      },
      {
        path: 'withheld-earnings',
        loadComponent: () =>
          import('./pages/withheld-earnings.component').then(
            (m) => m.WithheldEarningsComponent
          ),
      },
      {
        path: 'athlete-refunds',
        loadComponent: () =>
          import('./pages/stopped-subscriptions.component').then(
            (m) => m.StoppedSubscriptionsComponent
          ),
      },
      {
        path: 'audit-logs',
        loadComponent: () =>
          import('./pages/audit-logs.component').then((m) => m.AuditLogsComponent),
      },
      {
        path: 'chat',
        loadComponent: () =>
          import('./pages/chat.component').then((m) => m.ChatComponent),
      },
      {
        path: 'conversations',
        loadComponent: () =>
          import('./pages/conversations.component').then((m) => m.ConversationsComponent),
      },
      {
        path: 'settings',
        loadComponent: () =>
          import('./pages/settings.component').then((m) => m.SettingsComponent),
      },
      {
        path: 'notifications',
        loadComponent: () =>
          import('./pages/notifications.component').then(
            (m) => m.NotificationsComponent
          ),
      },
      {
        path: 'gallery',
        loadComponent: () =>
          import('./pages/gallery.component').then((m) => m.GalleryComponent),
      },
      {
        path: 'exercises',
        loadComponent: () =>
          import('./pages/exercises.component').then((m) => m.ExercisesComponent),
      },
      {
        path: 'nutrition-library',
        loadComponent: () =>
          import('./pages/nutrition-library.component').then((m) => m.NutritionLibraryComponent),
      },
      {
        path: 'feedback',
        loadComponent: () =>
          import('./pages/feedback.component').then((m) => m.FeedbackComponent),
      },
      {
        path: 'ratings',
        loadComponent: () =>
          import('./pages/ratings.component').then((m) => m.RatingsComponent),
      },
      {
        path: 'coming-soon/:feature',
        loadComponent: () =>
          import('./pages/coming-soon.component').then((m) => m.ComingSoonComponent),
      },
    ],
  },
  { path: '**', redirectTo: '' },
];
