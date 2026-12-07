// Non-interactive equivalent of `bubblewrap init --metaquest` for Cursed Arena.
// Usage: node gen-twa.js <projectDir> <manifestUrl> <versionName> <keystorePath> <passFile>
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const core = require(process.env.BW_CORE);

const [projectDir, manifestUrl, versionName, keystorePath, passFile] = process.argv.slice(2);
const versionCode = Math.round(parseFloat(versionName) * 10);

(async () => {
  fs.mkdirSync(projectDir, { recursive: true });
  const m = await core.TwaManifest.fromWebManifest(manifestUrl);
  m.isMetaQuest = true;
  m.minSdkVersion = 23;
  // 'immersive' is the only mode where Horizon OS exposes WebXR to a PWA ('2D' reports
  // immersive-vr unsupported). The page starts VR itself on load and has in-VR menus.
  m.horizonOSAppMode = 'immersive';
  m.display = 'standalone';
  m.orientation = 'default';
  m.features = { ...m.features, horizonPlatformSDK: { enabled: true } };
  m.packageId = 'io.github.cursedarena.app';
  m.name = 'Cursed Arena';
  m.launcherName = 'Cursed Arena';
  m.appVersionCode = versionCode;
  m.appVersionName = versionName;
  m.signingKey = { path: keystorePath, alias: 'cursedarena' };
  m.generatorApp = 'bubblewrap-cli';
  const manifestFile = path.join(projectDir, 'twa-manifest.json');
  await m.saveToFile(manifestFile);

  await new core.TwaGenerator().createTwaProject(projectDir, m, new core.ConsoleLog('gen'));
  const sum = crypto.createHash('sha1').update(fs.readFileSync(manifestFile)).digest('hex');
  fs.writeFileSync(path.join(projectDir, 'manifest-checksum.txt'), sum);

  if (!fs.existsSync(keystorePath)) {
    const pass = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(passFile, JSON.stringify({ keystorePassword: pass, keyPassword: pass, alias: 'cursedarena' }, null, 2));
    const jdk = new core.JdkHelper(process, await loadConfig());
    await new core.KeyTool(jdk).createSigningKey({
      fullName: 'Cursed Arena', organizationalUnit: 'Games', organization: 'Cursed Arena', country: 'US',
      password: pass, keypassword: pass, alias: 'cursedarena', path: keystorePath,
    });
    console.log('created signing key');
  }
  console.log(`generated v${versionName} (code ${versionCode})`);
})().catch((e) => { console.error(e); process.exit(1); });

async function loadConfig() {
  const c = JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.bubblewrap', 'config.json'), 'utf8'));
  return new core.Config(c.jdkPath, c.androidSdkPath);
}
