// @ts-nocheck
import { undone } from './ls-undone';
undone("src/coach/coach-alerts.service.ts", "return await this.store({ ...input, id });", "return await this.store(input);");
require('../community/safety/community-text-alert.spec');
require('./community-text-alert-rls.spec');
