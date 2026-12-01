import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = createApp(config);

app.listen(config.port, () => {
  console.log(`${config.siteName} を起動しました: http://localhost:${config.port}`);
  if (!config.clamdHost) {
    console.log('注意: CLAMD_HOST が未設定のため、ウイルス検査は組み込み検査（実行ファイル・EICAR 検出）のみです。');
  }
});
