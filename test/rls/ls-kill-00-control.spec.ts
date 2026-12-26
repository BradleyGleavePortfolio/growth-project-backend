// @ts-nocheck
import { undone } from './ls-undone';
undone("src/community/space-safety-alerts.ts", "const HALL = 'community/';", "const HALL = 'community/';");
undone("src/community/safety/community-safety.service.ts", "copies.delete(posterId);", "copies.delete(posterId);");
undone("src/coach/coach-alerts.service.ts", "return await this.store({ ...input, id });", "return await this.store({ ...input, id });");
undone("src/notifications/current-coach-inbox.ts", "return (await placesLedBy(db, userId)).includes(", "return (await placesLedBy(db, userId)).includes(");
require('../community/safety/community-text-alert.spec');
require('../space-photo-safety-alerts.spec');
require('./community-text-alert-rls.spec');
require('../community/safety/community-alert-wiring.spec');
