# Horizon Control — دليل التشغيل

## الملفات

- `horizon-control.js`: ملف التشغيل الوحيد. يحتوي خادم Node.js وواجهة HTML/CSS/JavaScript ومحرك اتصال Starling المدمج.
- هذا الملف: تعليمات التثبيت والتشغيل واستكشاف الأخطاء.

## المتطلبات

- Android مع Termux.
- Node.js 18 أو أحدث.
- تطبيق Starling يعمل، مع تفعيل Horizon Agent Control.
- ملف إعداد Starling موجود في:
  `/storage/emulated/0/Starling/horizon-control.json`

لا تشارك ملف الإعدادات أو قيمة `token` مع أي شخص.

## التثبيت

افتح Termux داخل مجلد المشروع، ثم ثبّت اعتماديات الواجهة والبوت الحالية:

```bash
pkg update
pkg install nodejs
npm install express socket.io mineflayer mineflayer-pathfinder mineflayer-armor-manager vec3
```

إضافة جمع البلوكات اختيارية:

```bash
npm install mineflayer-collectblock
```

## التشغيل

من مجلد المشروع:

```bash
node horizon-control.js
```

افتح العنوان المحلي الذي يظهر في Termux، غالبًا:

```
http://127.0.0.1:3000
```

كلمة مرور لوحة التحكم تظهر في Termux عند أول تشغيل، أو استخدم متغير البيئة `DASH_PASS` لتحديد كلمة مرور بنفسك.

## فحص Starling من الواجهة

1. افتح لوحة Horizon Control وسجّل الدخول.
2. انتقل إلى بطاقة Starling / Horizon Control.
3. اضغط «فحص Starling».
4. استخدم «قراءة حالة اللاعب» لعرض حالة اللعبة.
5. يمكن تجربة أمر مثل `inventory` من خانة الأوامر.

يجب أن يكون Starling مفتوحًا وأن يكون Horizon Agent Control مفعّلًا. إذا فشل الاتصال، تأكد من وجود ملف الإعدادات وصحة المنفذ والرمز، ولا ترسل الرمز في المحادثات أو الصور.

## ملاحظة عن اكتمال النقل

هذا الإصدار يضمّن اتصال Starling وأدوات الفحص والأوامر العامة في ملف التشغيل، لكنه لا يعني أن كل مهام MineBot القديمة انتقلت إلى Starling. ما زالت أجزاء من التشغيل القديم تعتمد على Mineflayer. لا تحذف اعتماديات Mineflayer ولا تعتبر التعدين والبناء والقتال والأتمتة منقولة قبل تنفيذ اختبارات فعلية لكل وظيفة.

## الخطوة التطويرية التالية

إنشاء طبقة محرك موحّدة داخل هذا الملف تربط دورة حياة كل بوت (الاتصال، الفصل، الحالة، السجل) بـStarling، ثم نقل الوظائف واحدةً تلو الأخرى مع اختبارات، قبل تعطيل Mineflayer نهائيًا.
