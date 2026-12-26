// @ts-nocheck
import { undone } from './ls-undone';
undone("src/coach/coach-alerts.service.ts", "where: { coach_id: coachId, client_id: clientId, alert_type: alertType },", "where: { client_id: clientId, alert_type: alertType },");
require('../community/safety/community-text-alert.spec');
