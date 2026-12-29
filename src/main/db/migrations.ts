import initSql from './migrations/0001_init.sql?raw'
import m2Sql from './migrations/0002_m2.sql?raw'
import m3Sql from './migrations/0003_m3.sql?raw'
import aiSql from './migrations/0004_ai.sql?raw'
import visualSql from './migrations/0005_visual.sql?raw'
import aiModelsSql from './migrations/0006_ai_models.sql?raw'
import groupsSql from './migrations/0007_groups_search.sql?raw'
import dupExcludeSql from './migrations/0008_dup_exclude.sql?raw'
import faceQualitySql from './migrations/0009_face_quality.sql?raw'
import faceDetScoreSql from './migrations/0010_face_det_score.sql?raw'
import faceFollowSql from './migrations/0011_face_follow.sql?raw'
import cleanupLegacySql from './migrations/0012_cleanup_legacy.sql?raw'

export interface Migration {
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'init', sql: initSql },
  { version: 2, name: 'm2_indexes', sql: m2Sql },
  { version: 3, name: 'm3_duplicates', sql: m3Sql },
  { version: 4, name: 'ai_indexes', sql: aiSql },
  { version: 5, name: 'visual_fingerprints', sql: visualSql },
  { version: 6, name: 'ai_categories_faces', sql: aiModelsSql },
  { version: 7, name: 'groups_search', sql: groupsSql },
  { version: 8, name: 'dup_exclude', sql: dupExcludeSql },
  { version: 9, name: 'face_quality', sql: faceQualitySql },
  { version: 10, name: 'face_det_score', sql: faceDetScoreSql },
  { version: 11, name: 'face_follow', sql: faceFollowSql },
  { version: 12, name: 'cleanup_legacy', sql: cleanupLegacySql }
]
