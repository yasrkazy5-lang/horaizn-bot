# Horizon Control

مشروع Horizon Control هو طبقة تحكم Node.js تتصل بمحرك Starling الموجود على جهاز Android عبر ملف التحكم المحلي.

## الحالة الحالية

- [x] قراءة إعدادات Starling من `horizon-control.json`.
- [x] اتصال TCP ومصادقة الرمز.
- [x] قراءة hello / status / state / inventory / entities / messages / events / screen.
- [x] أوامر الحركة والنظر والذهاب للإحداثيات.
- [x] أوامر كسر ووضع البلوكات والهجوم والشات وأوامر السيرفر.
- [x] مهلة اتصال ومعالجة أخطاء JSON والمصادقة.
- [ ] ربط محرك التحكم بواجهة MineBot الحالية.
- [ ] نقل مهام التعدين والبناء والقتال والمخزون إلى Starling واختبار كل مهمة على حدة.
- [ ] إزالة Mineflayer بعد اكتمال بدائل الوظائف واختبارات القبول.

**تنبيه:** هذه المرحلة هي نواة الاتصال والتحكم فقط. لا تعتبر بديلاً مكتملاً لـMineflayer ولا تشغّل جميع وظائف MineBot القديمة بعد.

## المتطلبات

- Node.js 18 أو أحدث.
- Starling يعمل على نفس جهاز Android.
- تفعيل Horizon agent control في Starling.
- وجود الملف:
  `/storage/emulated/0/Starling/horizon-control.json`

لا تنشر محتوى هذا الملف؛ يحتوي على رمز مصادقة خاص.

## الاستخدام

ضع `بوت_ماين_كرافت (1).js` (ملف التشغيل الوحيد؛ محرك Starling والواجهة HTML مدموجان بداخله) بجانب ملف Node.js الذي سيستخدمه:

```js
const { HorizonControl } = require('./horizon-control');

const horizon = new HorizonControl();

async function main() {
  console.log(await horizon.hello());
  console.log(await horizon.status());
  console.log(await horizon.inventory());
}

main().catch(error => {
  console.error('Horizon Control:', error.message);
});
```

يمكن تحديد مسار ملف الإعدادات عند الحاجة:

```js
const horizon = new HorizonControl({
  configPath: '/storage/emulated/0/Starling/horizon-control.json',
  timeout: 8000
});
```

## أوامر الواجهة البرمجية

```js
await horizon.move('forward', 2, { sprint: true });
await horizon.goto(20, -60, 10);
await horizon.look(1.2, 0.1);
await horizon.breakBlock(20, -60, 10);
await horizon.placeBlock(20, -60, 10, 'stone');
await horizon.attack();
await horizon.chat('Hello');
await horizon.command('time set day');
await horizon.stop();
```

أسماء الأوامر ومعاملاتها تعتمد على نسخة Starling المثبتة. يجب اختبارها على نسخة المستخدم قبل تفعيلها في مهام تلقائية.
