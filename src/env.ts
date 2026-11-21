// Loads `.env` from the working directory when there is one. Variables already set in the environment win.
import { existsSync } from 'node:fs'

if (existsSync('.env')) process.loadEnvFile('.env')
