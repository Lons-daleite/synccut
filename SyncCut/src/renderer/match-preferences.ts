import {z} from 'zod';
import {defaultMatchSettings,matchSettingsSchema,type MatchSettings} from '../shared/match';
import {legacyBrandKey} from '../shared/legacy-brand';

const key='synccut.match-preferences';
const schema=z.object({settings:matchSettingsSchema,unmatchedOnly:z.boolean()});
export type MatchPreferences=z.infer<typeof schema>;
type PreferenceStorage=Pick<Storage,'getItem'|'setItem'>;

export function readMatchPreferences(previous?:MatchSettings,storage?:PreferenceStorage):MatchPreferences{
 try{
  const preferences=storage??window.localStorage;
  const saved=preferences.getItem(key)??preferences.getItem(`${legacyBrandKey}.match-preferences`);
  if(saved)return schema.parse(JSON.parse(saved));
 }catch{/* No valid preference yet: retain the existing report/default behavior. */}
 return {settings:{...defaultMatchSettings,...previous},unmatchedOnly:false};
}

export function writeMatchPreferences(value:MatchPreferences,storage?:PreferenceStorage){
 // Incomplete or out-of-range input must not replace the last valid parameters.
 const parsed=schema.safeParse(value);if(!parsed.success)return;
 try{(storage??window.localStorage).setItem(key,JSON.stringify(parsed.data))}
 catch(error){console.warn('匹配参数记录未能保存：',error)}
}
