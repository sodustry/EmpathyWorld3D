import { Router } from 'express';

/** 利用規約・プライバシーポリシー・投稿ガイドライン・ヘルプ（NFR-05, FR-06）。 */
export default function pageRoutes() {
  const router = Router();
  const pages = {
    '/terms': ['terms', '利用規約'],
    '/privacy': ['privacy', 'プライバシーポリシー'],
    '/guidelines': ['guidelines', '投稿ガイドライン'],
    '/help': ['help', 'ヘルプ・権利侵害の申し立て'],
    '/licenses': ['licenses', '利用条件（ライセンス）について'],
  };
  for (const [url, [view, title]] of Object.entries(pages)) {
    router.get(url, (req, res) => res.render(`pages/${view}`, { title }));
  }
  return router;
}
