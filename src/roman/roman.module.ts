/**
 * RomanModule — Phase 1 chat MVP wiring (brief §1.2).
 *
 * The module is ALWAYS imported by AppModule (so the module-graph cycle guard
 * keeps exercising it), but the surface is dark by default: RomanFeatureGuard
 * returns 404 on every route while FEATURE_ROMAN_CHAT_ENABLED is OFF, and
 * RomanService re-checks the flag before any Anthropic call. This mirrors the
 * DunningV2Module / PayoutsV2Module posture (mount-then-self-gate) rather than
 * a conditional import, which keeps the dependency graph static and testable.
 *
 * PrismaService is provided by its @Global module. Roman owns its OWN Anthropic
 * client behind ROMAN_ANTHROPIC_CLIENT (brief §4) to keep a clean blast radius
 * away from the churned src/ai/* coach-AI adapter.
 */

import { Module } from '@nestjs/common';
import { RomanController } from './roman.controller';
import { RomanChatsController } from './roman-chats.controller';
import { RomanMessageReportController } from './roman-message-report.controller';
import { RomanMessageReportService } from './roman-message-report.service';
import { ReportAlertService } from '../report-alerts/report-alert.service';
import { RomanUsageController } from './roman-usage.controller';
import { RomanService } from './roman.service';
import { RomanFeatureGuard } from './roman-feature.guard';
import { romanAnthropicClientProvider } from './anthropic-client.provider';
import { RomanErasureSweep } from './roman-erasure.sweep';
import { RomanTimelineReader } from './memory/roman-timeline.reader';
import { RomanReadToolbox } from './tools/roman-read-tools';
import { ROMAN_TOOLBOX } from './tools/roman-tool.types';
import { RomanClientContextService } from './context/roman-client-context.service';
import { RomanCoachClientService } from './context/roman-coach-client.service';
import { RomanConsultationIntakeSource } from './context/roman-consultation.source';
import { PlaybookSignalsService } from './playbook/playbook-signals.service';
import { PlaybookSourceCollector } from './playbook/playbook-sources';
import { PlaybookBuilderService } from './playbook/playbook-builder.service';
import { PlaybookBuilderScheduler } from './playbook/playbook-builder.scheduler';
import { RomanContextController } from './context/roman-context.controller';
import { RomanCoachMethodAugmenter } from './playbook/roman-coach-method.augmenter';
import { ROMAN_COACH_METHOD_AUGMENTER } from './augment/roman-turn-augmenter';
import { ROMAN_SAFETY_INTAKE_SOURCE } from './context/roman-client-context.types';
import { romanTurnAugmentersProvider } from './augment/roman-turn-augmenter';
import {
  ROMAN_CLIENT_MEMORY_AUGMENTER,
  RomanClientMemoryAugmenter,
} from './memory/roman-client-memory.augmenter';
import { RomanBackgroundSpendService } from './background/roman-background-spend';
import { RomanNotesWriter } from './memory/roman-notes.writer';
import { RomanNotesScheduler } from './memory/roman-notes.scheduler';
import { CoachModule } from '../coach/coach.module';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { RomanContextInvalidationInterceptor } from './context/roman-context-invalidation';
import { CopilotTurnService } from '../copilot/copilot-turn';
import { RomanHealthController } from './health/roman-health.controller';
import { RomanModelHealthService } from './health/roman-model-health.service';

@Module({
  // CoachAlertsService: the coach alert after an urgent-symptoms reply.
  imports: [CoachModule],
  // RomanChatsController (list + delete own chats) is not behind the chat
  // feature flag: deleting your chats never depends on Roman being on.
  // RomanContextController: GET /roman/context/me, the client's own view of
  // exactly what Roman is grounded in (behind the chat flag, students only).
  // RomanUsageController: GET /me/roman/usage, the client's daily Roman counts.
  // RomanMessageReportController: POST /roman/messages/:id/report (ROMAN-HOLD-BE), also not behind
  // the chat flag: a client who can see a Roman reply can always report it.
  // RomanHealthController: GET /health/roman (ROMAN-HEALTH-BE), public and not behind the flag.
  controllers: [
    RomanController,
    RomanChatsController,
    RomanMessageReportController,
    RomanContextController,
    RomanUsageController,
    RomanHealthController,
  ],
  // RomanErasureSweep runs regardless of FEATURE_ROMAN_CHAT_ENABLED: finishing
  // the erasure of chats a client deleted is a privacy duty, not a chat feature.
  // Grounding (OR-113-2): the context builder and its REQUIRED consultation
  // source (B-R3-1: the real #607 intake reader, never a silent default).
  providers: [
    RomanService,
    RomanMessageReportService,
    // B-REPORTALERT-125 (B1-1223): a Roman report emails the support inbox, as the DM and community ones do.
    ReportAlertService,
    RomanFeatureGuard,
    romanAnthropicClientProvider,
    // R11-P4: the coach-method block (null unless FEATURE_ROMAN_PLAYBOOK is on).
    { provide: ROMAN_COACH_METHOD_AUGMENTER, useClass: RomanCoachMethodAugmenter },
    RomanErasureSweep,
    // R11-T1: read tools for the caller's own logs (used only by the R11-T2B loop).
    RomanTimelineReader,
    RomanReadToolbox,
    { provide: ROMAN_TOOLBOX, useExisting: RomanReadToolbox },
    RomanClientContextService,
    // COACH-ROMAN-CLIENT-BE: which client a coach's turn is about, and that client's own numbers.
    RomanCoachClientService,
    // R11-P3b: playbook signals, sources, builder and its schedule (all inert
    // while FEATURE_ROMAN_PLAYBOOK is off).
    PlaybookSignalsService,
    PlaybookSourceCollector,
    PlaybookBuilderService,
    PlaybookBuilderScheduler,
    RomanConsultationIntakeSource,
    { provide: ROMAN_SAFETY_INTAKE_SOURCE, useExisting: RomanConsultationIntakeSource },
    // R11-M5: the client-memory block (inert unless FEATURE_ROMAN_MEMORY is on;
    // the R11-T2A seam drops it for clients without the 'memory' grant).
    { provide: ROMAN_CLIENT_MEMORY_AUGMENTER, useClass: RomanClientMemoryAugmenter },
    // R11-00 seams: the turn-augmenter list (empty until a v1.1 slice
    // provides its kind token) and the background spend admission.
    romanTurnAugmentersProvider,
    RomanBackgroundSpendService,
    // R11-M4: notes from chats (inert while FEATURE_ROMAN_MEMORY is off).
    RomanNotesWriter,
    RomanNotesScheduler,
    // COPILOT-BE2: Path Copilot turns (numbered facts, the suggestion row, the message views).
    CopilotTurnService,
    // ROMAN-HEALTH-BE: the model probe behind GET /health/roman (no model call while the flag is off).
    RomanModelHealthService,
    // ROMANCACHE: every successful app write drops the writer's Roman context
    // memo (and their clients', for a coach) before the response is sent.
    { provide: APP_INTERCEPTOR, useClass: RomanContextInvalidationInterceptor },
  ],
  exports: [RomanService, RomanBackgroundSpendService],
})
export class RomanModule {}
