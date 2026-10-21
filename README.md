# Pipeline Board

หน้าเว็บสรุปสถานะ GitLab pipeline ล่าสุดของแต่ละ repo แยกตาม environment — DEV / และ env ที่ตั้งเองจาก tag
(เช่น `staging-1.4.2`, `prod-1.4.1`) รันบนเครื่องตัวเอง เปิดดูที่ http://localhost:8090

- เห็นทุก repo ในหน้าเดียว แยกหมวด UI / API / Gateway / Mockup ย่อขยายได้
- แต่ละช่องบอกสถานะ + เวอร์ชัน + แถบ stage (build → package → deploy) คลิกเพื่อดูรายละเอียดและลิงก์ไป log ของ job
- ป้าย **MR n** ใต้ชื่อ repo บอกจำนวน MR ที่เปิดอยู่ คลิกเพื่อดูรายการ MR ทีละอัน (branch, คนเปิด, conflict) และลิงก์ไปหน้า MR
- บอกว่า env ไหนเวอร์ชันตามหลัง env ก่อนหน้า, กรอง/ค้นหา/เรียงลำดับ, แจ้งเตือนบน desktop เมื่อ pipeline จบ
- ปุ่ม copy เวอร์ชันในคอลัมน์ที่เลือก ตาม format ที่ตั้งได้ เช่น `{repo}-{version}` → `api-orders-1.4.2`
- หน้า **My work** (http://localhost:8090/issues) — issue ที่เปิดอยู่ จัดกลุ่มตาม label สถานะ มี due date กรองตาม milestone ได้
  นับว่าเป็นงานเรา ถ้า assign ให้เรา / ติด label ของเรา / มีคน @mention / เราปักหมุดเอง และมีมุม "No owner" ไว้กวาดหางานที่ยังไม่มีเจ้าของ
  แยกแท็บตามโปรเจค (เพิ่มได้ใน Settings → Issues) แต่ละแท็บตั้ง label สถานะ / Done from / label ของเรา เองได้จาก ⚙ มุมขวา
  และดึงลำดับสถานะจาก issue board ของ GitLab ได้ในคลิกเดียว

## ก่อนใช้

1. ต้องเข้า GitLab ของตัวเองได้จากเครื่องนี้ (ต่อ VPN ถ้าจำเป็น)
2. สร้าง GitLab personal access token ของตัวเอง
   - GitLab → รูปโปรไฟล์ → **Edit profile → Access tokens → Add new token**
   - ติ๊ก **`read_api`** (จำเป็น) และ **`read_user`** (ถ้าอยากได้แจ้งเตือน "My pipelines")
   - ไม่ต้องให้สิทธิ์เขียนใดๆ — โปรแกรมนี้อ่านอย่างเดียว

## Windows

1. ดับเบิลคลิก **`PipelineBoard.exe`**
   - ครั้งแรกอาจขึ้น "Windows protected your PC" → กด **More info → Run anyway** (โปรแกรมไม่ได้ซื้อ certificate)
2. browser จะเปิดหน้า board ให้เอง และหน้า Settings จะเด้งขึ้นมาให้ตั้งค่าครั้งแรก
3. โปรแกรมทำงานเบื้องหลัง ไม่มีหน้าต่าง — ปิดได้จาก ⚙ Settings → **Quit app**
4. เปิดใหม่ครั้งหน้า: ดับเบิลคลิก exe อีกที (ถ้ายังรันอยู่ มันจะแค่เปิดหน้าเว็บให้)

## macOS

1. แตกไฟล์ zip แล้วเปิดโฟลเดอร์ `mac`
2. **ครั้งแรก:** คลิกขวาที่ **`Open Pipeline Board.command`** → **Open** → **Open** อีกครั้ง
   (macOS จะเตือนว่าไม่รู้จักผู้พัฒนา เพราะไม่ได้ลงทะเบียนกับ Apple)
3. จะมีหน้าต่าง Terminal เปิดค้างไว้ — นั่นคือตัวโปรแกรม อย่าปิดตอนใช้งาน
4. browser จะเปิดหน้า board ให้เอง และหน้า Settings จะเด้งขึ้นมาให้ตั้งค่าครั้งแรก
5. ครั้งต่อไปดับเบิลคลิก `Open Pipeline Board.command` ได้เลย

## ตั้งค่าครั้งแรก (⚙ มุมขวาบน)

1. **GitLab address** — เช่น `https://gitlab.example.com`
2. **Environment columns** — prefix ของ tag เรียงตามลำดับการ deploy เช่น `staging, prod`
   (tag `staging-1.4.2` จะไปอยู่คอลัมน์ staging เวอร์ชัน 1.4.2)
3. **DEV deploy job** — ชื่อ job ที่ deploy ขึ้น DEV (เช่น `deploy_dev`) ทุก pipeline ที่รัน job นี้ (main, development, branch, MR) รวมอยู่ในคอลัมน์ DEV ช่องเดียว แสดงอันล่าสุด คลิกช่องเพื่อดู deploy ก่อนหน้า ปล่อยว่างจะได้คอลัมน์ main แทน
4. **Token** — วาง token แล้วกด **Check & save** ถ้าสิทธิ์ไม่พอจะบอกว่าขาด scope อะไร
5. **Repositories** — เพิ่ม group (ได้ทุก repo ข้างใน) หรือ project เดี่ยว วาง path หรือ URL ของ GitLab ได้เลย
6. **Hidden repos** — ซ่อน repo ที่ไม่ใช้ ใช้ `*` แทนอะไรก็ได้ เช่น `*legacy*`

ค่าตั้งทั้งหมด (รวม token) เก็บอยู่ในเครื่องที่ `~/.pipeline-board/config.json` เท่านั้น ไม่ถูกส่งไปที่ไหนนอกจาก GitLab ที่ตั้งไว้

## สำหรับนักพัฒนา

- รันจาก source: ต้องมี [Node.js](https://nodejs.org) 18+ แล้ว `node server.js --open`
  (Windows: `run-hidden.vbs` รันแบบไม่มีหน้าต่าง)
- Build โปรแกรมสำเร็จรูป: ต้องมี [Bun](https://bun.sh) แล้ว `bun build.js` → ได้ `dist/PipelineBoard-windows.zip` และ `dist/PipelineBoard-mac.zip`
- ไฟล์: `server.js` (ดึงข้อมูล GitLab + API ของหน้าเว็บ), `index.html` (หน้าเว็บทั้งหมด), `app.js` (entry ของตัว build)
