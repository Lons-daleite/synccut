import {build} from 'esbuild';
import {readdir,mkdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
await mkdir('build-tests',{recursive:true});
const scratch=path.resolve('evidence/unit-temp');
await mkdir(scratch,{recursive:true});
await build({entryPoints:['src/main/recovery-worker.ts'],outfile:'build-tests/recovery-worker.cjs',bundle:true,platform:'node',format:'cjs',target:'node24'});
const tests=(await readdir('tests')).filter(x=>x.endsWith('.test.ts'));
for(const test of tests)await build({entryPoints:['tests/'+test],outfile:'build-tests/'+test.replace('.ts','.cjs'),bundle:true,platform:'node',format:'cjs',target:'node24'});
// Each media test launches real decoders/workers. Run files serially so that
// ordinary regression timeouts do not measure competition between test suites.
const p=spawn(process.execPath,['--test','--test-concurrency=1',...tests.map(x=>'build-tests/'+x.replace('.ts','.cjs'))],{stdio:'inherit',windowsHide:true,env:{...process.env,TEMP:scratch,TMP:scratch,TMPDIR:scratch}});
p.on('exit',code=>process.exit(code??1));
