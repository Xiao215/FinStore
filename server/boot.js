// Imported first by server/index.js. ES modules run their imports before
// their own body, so a check written in index.js would run after db.js had
// already opened (and possibly migrated) the database. This module has no
// imports that touch the disk, so settings that would make every request fail
// stop the process before anything is created.
import { checkConfig } from './config.js';

checkConfig();
