/* ============================================================
   云陪玩网关 · 本地 mock（仅开发预览用，不参与部署）
   ------------------------------------------------------------
   目的：没有真实 appkey 也能把「绑定 → 同步 → 老板端看余额和账单」
        整条链路跑通，并且可以稳定复现各种边界（翻页、超 31 天窗口）。
   开启方式：dev-server 默认启用；设了 PB_APP_KEY 则自动改用真实网关。
   ============================================================ */

/* 固定种子的伪随机，保证每次启动数据一致 */
let seed = 20261204;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = arr => arr[Math.floor(rnd() * arr.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const bj = () => new Date(Date.now() + 8 * 3600 * 1000);
const ymd = d => d.toISOString().slice(0, 10);
const ymdhms = d => d.toISOString().slice(0, 19).replace('T', ' ');
const dayOffset = n => new Date(bj().getTime() - n * 86400e3 + int(0, 20) * 3600e3);

const NAMES = ['小鹿', '阿柚', '七月', '老王'];
const EXTRA = Array.from({ length: 116 }, (_, i) => '老板' + String(i + 1).padStart(3, '0'));
const ALL = [...NAMES, ...EXTRA];

/* ---------- 会员 ---------- */
const members = ALL.map((nickname, i) => {
  /* 前四位给固定余额，方便对照：小鹿 980 / 阿柚 320.50 / 七月 0 / 老王 5200 */
  const fixed = [98000, 32050, 0, 520000][i];
  const balance = i < 4 ? fixed : int(0, 3000) * 100;
  return {
    member_id: 1001 + i,
    nickname,
    level: pick(['普通', '黄金', '铂金', '钻石']),
    balance: (balance / 100).toFixed(2),
    discount: pick(['1.00', '0.98', '0.95', '0.93']),
    responsible: pick(['阿杰', '小雨', '阿KEN']),
    status: i >= 4 && i % 20 === 0 ? 'N' : 'Y',
    remark: null,
    create_at: ymdhms(dayOffset(int(30, 300))),
    wx_bound: i % 3 === 0 ? 1 : 0
  };
});

/* ---------- 充值单 ---------- */
const recharges = [];
let rid = 90001;
const addR = (nickname, amount, daysAgo, status = '已充值', gift = 0) => {
  const m = members.find(x => x.nickname === nickname);
  recharges.push({
    recharge_id: rid++,
    member_id: m ? m.member_id : null,
    member: nickname,
    responsible: pick(['阿杰', '小雨']),
    amount: amount.toFixed(2),
    gift_amount: gift.toFixed(2),
    discount: '1.00',
    status,
    source: pick(['admin', 'group', 'text_import']),
    remarks: status === '已充值' ? '' : '待财务确认',
    create_at: ymdhms(dayOffset(daysAgo)),
    update_at: ymdhms(dayOffset(daysAgo))
  });
};

addR('小鹿', 500, 28); addR('小鹿', 800, 18); addR('小鹿', 1000, 6, '已充值', 50);
addR('阿柚', 300, 25); addR('阿柚', 200, 5, '已充值', 5);
addR('老王', 5200, 12); addR('老王', 5000, 3);
addR('七月', 388, 1, '待审核');
for (let i = 4; i < 40; i++) addR(pick(EXTRA), pick([200, 300, 500, 1000, 2000]), int(1, 29));

/* ---------- 订单（is_card=Y 才算划卡消费） ---------- */
const orders = [];
let oid = 70001;
const GAMES = ['王者荣耀', '三角洲', '无畏契约', '英雄联盟', '和平精英', '永劫无间'];
const addO = (nickname, price, daysAgo, isCard = 'Y', status = '已结单') => {
  const d = dayOffset(daysAgo);
  const team = Math.round(price * 0.2 * 100) / 100;
  orders.push({
    order_id: oid++,
    order_type: 'project',
    type: pick(GAMES),
    status,
    member: nickname,
    playmate: pick(['小鹿', '阿柚', '七月', '橘子', '团子']),
    dispatch: pick(['阿杰', '小雨']),
    receive: pick(['阿KEN', '小满']),
    inviter: null,
    duration: '2.00',
    total_price: price.toFixed(2),
    team_share: team.toFixed(2),
    playmate_share: (price - team).toFixed(2),
    dispatch_share: '0.00',
    receive_share: '0.00',
    inviter_share: null,
    is_card: isCard,
    remarks: '',
    create_at: ymdhms(d),
    update_at: ymdhms(d)
  });
};

addO('小鹿', 120, 27); addO('小鹿', 198, 16); addO('小鹿', 88, 9); addO('小鹿', 260, 4); addO('小鹿', 66, 1);
addO('阿柚', 198, 22); addO('阿柚', 120, 8); addO('阿柚', 88, 2);
addO('老王', 520, 11); addO('老王', 380, 6); addO('老王', 260, 2, 'Y'); addO('老王', 120, 1, 'N');
for (let i = 0; i < 60; i++) addO(pick(EXTRA), pick([66, 88, 120, 198, 260, 380]), int(1, 29), rnd() > 0.2 ? 'Y' : 'N');

/* ---------- 余额自洽：期初 + 已充值(含赠送) − 划卡消费 ----------
   平台真实数据本来就是这个关系，mock 也照着算，
   免得演示时「账单加起来」和「余额」对不上让人怀疑逻辑。 */
for (const m of members) {
  const init = Math.round(Number(m.balance) * 100);
  const inflow = recharges
    .filter(r => r.member === m.nickname && r.status === '已充值')
    .reduce((a, r) => a + Math.round(Number(r.amount) * 100) + Math.round(Number(r.gift_amount) * 100), 0);
  const outflow = orders
    .filter(o => o.member === m.nickname && o.is_card === 'Y' && o.status === '已结单')
    .reduce((a, o) => a + Math.round(Number(o.total_price) * 100), 0);
  m.balance = (Math.max(0, init + inflow - outflow) / 100).toFixed(2);
}

/* ---------- 网关分发 ---------- */
const ok = data => ({ code: 200, message: 'success', request_id: 'mock' + Math.random().toString(16).slice(2, 10), data });
const bad = (code, message) => ({ code, message, request_id: 'mock' + Math.random().toString(16).slice(2, 10), data: null });

const inRange = (t, s, e) => {
  if (!t) return false;
  const d = t.slice(0, 10);
  return d >= s && d <= e;
};

export function gateway(path, data = {}) {
  const page = Math.max(1, Number(data.page) || 1);
  const size = Math.min(100, Math.max(1, Number(data.page_size) || 20));
  const slice = list => ({
    list: list.slice((page - 1) * size, page * size),
    total: list.length, page, page_size: size
  });

  switch (path) {
    case '/member/list': {
      let list = members;
      if (data.keyword) list = list.filter(m => m.nickname.includes(String(data.keyword)));
      if (data.status) list = list.filter(m => m.status === data.status);
      list = [...list].sort((a, b) => a.member_id - b.member_id);
      return ok(slice(list));
    }
    case '/member/detail': {
      const m = members.find(x => x.member_id === Number(data.member_id));
      return m ? ok(m) : bad(404, '会员不存在');
    }
    case '/recharge/list': {
      if (!data.start_time || !data.end_time) return bad(400, 'start_time / end_time 必填');
      let list = recharges.filter(r => inRange(r.create_at, data.start_time, data.end_time));
      if (data.status) list = list.filter(r => r.status === data.status);
      if (data.member_id) list = list.filter(r => r.member_id === Number(data.member_id));
      if (data.member) list = list.filter(r => r.member === data.member);
      list = [...list].sort((a, b) => data.sort_order === 'desc'
        ? b.create_at.localeCompare(a.create_at)
        : a.create_at.localeCompare(b.create_at));
      return ok(slice(list));
    }
    case '/order/list': {
      if (!data.start_time || !data.end_time) return bad(400, 'start_time / end_time 必填');
      let list = orders.filter(o => inRange(o.create_at, data.start_time, data.end_time));
      if (data.status) list = list.filter(o => o.status === data.status);
      if (data.member) list = list.filter(o => o.member === data.member);
      if (data.order_type) list = list.filter(o => o.order_type === data.order_type);
      list = [...list].sort((a, b) => data.sort_order === 'desc'
        ? b.create_at.localeCompare(a.create_at)
        : a.create_at.localeCompare(b.create_at));
      return ok(slice(list));
    }
    case '/order/detail': {
      const o = orders.find(x => x.order_id === Number(data.order_id));
      return o ? ok(o) : bad(404, '订单不存在');
    }
    case '/user/list': {
      const list = ['小鹿', '阿柚', '七月', '橘子', '团子'].map((n, i) => ({
        user_id: 501 + i, nickname: n, role: pick(['陪玩', '派单', '接待']), status: 'Y'
      }));
      return ok(slice(list));
    }
    case '/stats/overview': {
      const s = data.start_date, e = data.end_date;
      const os = orders.filter(o => inRange(o.create_at, s, e) && (!data.status || o.status === data.status));
      const rs = recharges.filter(r => inRange(r.create_at, s, e) && r.status === '已充值');
      const sum = (arr, k) => arr.reduce((a, x) => a + Number(x[k] || 0), 0);
      return ok({
        start_date: s, end_date: e, order_status: data.status || '已结单',
        order_count: os.length,
        total_price: sum(os, 'total_price').toFixed(2),
        team_share: sum(os, 'team_share').toFixed(2),
        playmate_count: new Set(os.map(o => o.playmate)).size,
        recharge_count: rs.length,
        recharge_amount: sum(rs, 'amount').toFixed(2),
        recharge_gift_amount: sum(rs, 'gift_amount').toFixed(2)
      });
    }
    case '/stats/daily': {
      const out = [];
      const s = new Date(data.start_date + 'T00:00:00Z');
      const e = new Date(data.end_date + 'T00:00:00Z');
      for (let d = s; d <= e; d = new Date(d.getTime() + 86400e3)) {
        const day = ymd(d);
        const os = orders.filter(o => o.create_at?.slice(0, 10) === day && o.status === '已结单');
        const rs = recharges.filter(r => r.create_at?.slice(0, 10) === day && r.status === '已充值');
        out.push({
          date: day, order_count: os.length,
          total_price: os.reduce((a, o) => a + Number(o.total_price), 0).toFixed(2),
          team_share: os.reduce((a, o) => a + Number(o.team_share), 0).toFixed(2),
          recharge_count: rs.length,
          recharge_amount: rs.reduce((a, r) => a + Number(r.amount), 0).toFixed(2)
        });
      }
      return ok({ list: out, total: out.length, page: 1, page_size: out.length });
    }
    default:
      return bad(404, '接口不存在');
  }
}
