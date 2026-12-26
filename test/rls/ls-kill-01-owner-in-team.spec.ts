// @ts-nocheck
import { undone } from './ls-undone';
undone("src/community/space-safety-alerts.ts", "user: { role: 'coach' },", "user: { role: { in: ['coach', 'owner'] } },");
require('../community/safety/community-text-alert.spec');
require('./community-text-alert-rls.spec');
