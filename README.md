# Pipeline Board

หน้าเว็บรวมงานจาก GitLab ไว้ที่เดียว รันบนเครื่องตัวเอง เปิดดูที่ http://localhost:8090 — มี 4 หน้า:
**Pipelines** (สถานะ pipeline ล่าสุดของทุก repo แยกตาม environment), **My work** (issue ของเรา + comment + MR + สถานะบน DEV),
**Runners** (runner ที่ใช้ร่วมกันทั้งหมด ตัวไหนว่าง ตัวไหนทำอะไรอยู่) และ **Wiki** (อ่าน vault ของแต่ละ product)
กดปุ่ม **?** มุมขวาบนเพื่อดูคู่มือในแอป

## Pipelines (http://localhost:8090)

- **แยกแท็บตาม group / project** ที่เพิ่มไว้ใน Settings → Repositories แต่ละแท็บมีคอลัมน์ของตัวเอง (ทีมต่างกันตั้ง tag ต่างกัน)
  กด ⚙ ข้างแท็บเพื่อตั้งชื่อ, env columns, ปุ่ม copy และ DEV job ของแท็บนั้น — แอปไล่ดู tag ของ repo ในแท็บแล้วเสนอ prefix ที่ใช้บ่อยให้กดเลือก
  ช่องไหนเว้นว่างจะใช้ค่า default จาก ⚙ Settings · ตัวเลขแดงบนแท็บ = จำนวนช่องที่ failed ในแท็บนั้น
- หนึ่งแถว = หนึ่ง repo แยกหมวด UI / API / Gateway / Mockup ย่อขยายได้
- คอลัมน์ **DEV** = pipeline ล่าสุดที่ deploy ขึ้น DEV (จาก branch / MR / main ไหนก็ได้) คอลัมน์ถัดไปเป็น env จาก tag เช่น `staging-1.4.2`, `prod-1.4.1`
  — tag ที่มีชื่อย่อ repo นำหน้าก็ได้ เช่น `auth-preprod-1.0.37` ไปอยู่คอลัมน์ `preprod` (ถ้ามีทั้ง `sit` และ `qa-sit` อันที่ยาวกว่าชนะ)
- แต่ละช่องบอกสถานะ + เวอร์ชัน + แถบ stage (build → package → deploy) คลิกเพื่อเปิดแผงรายละเอียด: job, branch, commit, deploy DEV ก่อนหน้า และลิงก์ไป log
- ป้าย **MR n** ใต้ชื่อ repo = MR ที่เปิดอยู่ คลิกดูรายการ (branch, คนเปิด, conflict)
- บอกว่า env ไหนเวอร์ชันตามหลัง env ก่อนหน้า, กรอง / ค้นหา / เรียงลำดับ, แจ้งเตือนบน desktop เมื่อ pipeline จบ
- ปุ่ม copy เวอร์ชันในคอลัมน์ที่เลือก ตาม format ที่ตั้งได้ เช่น `{repo}-{version}` → `api-orders-1.4.2`

## My work (http://localhost:8090/issues)

- **My tasks** (บนสุด): งานที่เราเพิ่มเอง ไม่ต้องเป็น issue เช่นที่มีคนสั่งมาทางไลน์ — พิมพ์ว่างานอะไร ใส่ due date หรือไม่ใส่ก็ได้ แล้วกด Add · แก้ข้อความ/วันได้ในแถวเลย · ติ๊กเมื่อเสร็จ (ย้ายไปพับไว้ใต้ Done) · เรียงตาม due ที่ใกล้สุดก่อน เลย due เป็นสีแดง ใกล้ถึงเป็นสีส้ม · เก็บไว้ในเครื่องนี้ (`~/.pipeline-board/todos.json`) ไม่ส่งขึ้น GitLab · วันที่แสดงเป็น dd/mm/yyyy (คลิกเพื่อเลือกจากปฏิทิน)
- งานที่มี due จะ **เด้งในกระดิ่ง** ก่อนถึงวัน 1 วัน, วันที่ถึง และเมื่อเลยกำหนด (แต่ละครั้งนับเป็นรายการใหม่ + desktop alert ถ้าเปิดไว้) กด ✓ Done ในกระดิ่ง = ติ๊กงานนั้นว่าเสร็จ
- issue ที่เปิดอยู่ จัดกลุ่มตาม label สถานะ มี due date กรองตาม milestone ได้ แยกแท็บตามโปรเจค (เพิ่มได้ใน Settings → Issues)
- แต่ละกลุ่มสถานะเลือกการเรียงเองได้ที่ dropdown ขวาของหัวกลุ่ม: due date (ค่าเริ่มต้น), เลข issue, เวลาที่ **เข้าสถานะนี้** หรือเวลาอัปเดต — ทั้งน้อยไปมาก / มากไปน้อย จำแยกต่อแท็บโปรเจค (เรียงตามเวลาเข้าสถานะ คอลัมน์ขวาสุดจะเปลี่ยนเป็น "อยู่สถานะนี้มานานเท่าไร")
- นับว่าเป็นงานเรา ถ้า assign ให้เรา / ติด label ของเรา / มีคน @mention / เราปักหมุดเอง — มีแท็บ "No owner" ไว้กวาดงานที่ยังไม่มีเจ้าของ
- แต่ละแท็บตั้ง label สถานะ / Done from / label ของเรา ได้จาก ⚙ ข้างแท็บ และดึงลำดับสถานะจาก issue board ของ GitLab ได้ในคลิกเดียว
- ป้าย **on DEV** = MR ที่ผูกกับ issue อยู่บน DEV ตอนนี้, **was on DEV** = เคยขึ้นแต่โดน branch อื่น deploy ทับแล้ว
- ปุ่ม **→ Done Dev** ขึ้นเมื่องานอยู่บน DEV แล้วแต่สถานะยังไม่ถึง (ชื่อตามค่า Done from) กดเพื่อย้ายสถานะได้เลย
- **คลิก issue** = เปิดแผงด้านข้าง (Ctrl+คลิก = เปิดใน GitLab):
  - comment แสดงแบบเดียวกับ GitLab (code block, ตาราง, ลิงก์, @mention) และ reply อยู่ใต้ comment ที่ตอบ เป็น thread เหมือน GitLab · เลือก **Oldest first / Newest first** ได้ที่หัวข้อ Comments (Newest first ช่องเขียนจะย้ายขึ้นไปด้านบน)
  - MR ที่ผูกไว้ พร้อมสถานะ merge และสถานะบน DEV
  - ย้ายสถานะ, เพิ่ม/ลบ label, เขียน comment หรือกด **↩ Reply** ตอบใน thread (เขียน markdown ได้: ปุ่มตัวหนา / code / code block / ลิงก์ / list / quote, ปุ่ม **Preview** ให้ GitLab render ให้ดูก่อนส่ง, Ctrl+Enter ส่ง) — ต้องใช้ token ที่มีสิทธิ์ `api` ทุกอย่างเขียนลง GitLab จริงทันทีในชื่อของเรา
    (เพิ่ม label ที่ยังไม่มีใน GitLab แอปจะถามก่อน เพราะ GitLab จะสร้าง label ใหม่ให้)

## Runners (http://localhost:8090/runners)

- runner ทุกตัวที่ group / project บน board ใช้ได้ (runner แบบ shared ใช้ร่วมกันทั้งบริษัท) สรุปจำนวน Busy / Idle / Offline
- การ์ดแต่ละตัวบอก OS, CPU, version, tag และสิ่งที่กำลังทำ: job อะไร repo ไหน ของใคร รันมานานแค่ไหน (กดไปหน้า log ได้)
- **Waiting for a runner** = job ใน repo ของเราที่รอคิวอยู่ ถ้าไม่มี runner ที่ online ตัวไหนมี tag ตรง จะเตือนเป็นสีส้ม
- กล่องตัวเลขด้านบนกดเพื่อกรองการ์ดได้ (Busy / Idle / Offline / Failed 24h)
- **Failure log** = job ที่ fail ใน repo ของเราย้อนหลัง 7 วัน (เก็บไว้ที่ `~/.pipeline-board/failures.json`): runner ตัวไหน job อะไร เพราะอะไร ตอนไหน
  แยกได้ว่า **runner ทำพัง** (runner system failure, stuck, API failure) หรือ **script ของ job เอง** fail — runner ที่พังเพราะตัวเอง 2 ครั้งขึ้นไปใน 24 ชม. ขึ้นป้าย Unhealthy
  การ์ด runner บอกจำนวนที่ fail ใน 24 ชม. + ครั้งล่าสุด คลิกเพื่อกรอง log เฉพาะตัวนั้น
- ข้อจำกัด: busy / idle เห็นได้ทุกตัว แต่ว่ารัน job อะไรจะรู้เฉพาะ job ใน repo ที่อยู่บน board เพราะ GitLab ให้ดูรายการ job ของ runner เฉพาะ admin

## Wiki (http://localhost:8090/wiki)

- อ่าน vault ของทีม: repo ของโน้ต markdown หนึ่ง repo ต่อหนึ่ง product ที่อยู่รวมกันใน group เดียว (เช่น `<team>/product_wiki`)
- ตั้ง group ใน ⚙ Settings → **Wiki** แล้วกด **Choose vaults…** ติ๊กตัวที่อยากเห็น (สูงสุด 30) — แต่ละตัวเป็นหนึ่งแท็บบนหน้า Wiki
- ซ้ายเป็นไฟล์ของ vault เรียงตามชั้น (`index.md`, `01_raw`, `02_analysis`, `03_wiki`, …) blueprint / log ที่ขึ้นต้นด้วยวันที่เรียงใหม่สุดก่อน
  — ไฟล์ระบบ (`.obsidian`, `.idea`, …), `templates/` และโฟลเดอร์รูป `*-attachments/` ซ่อนไว้ ติ๊ก **Show hidden** ด้านล่างเพื่อดู · ไฟล์ที่ไม่ใช่โน้ต (docx, sql) เปิดใน GitLab
- ลิงก์ในโน้ตเปิดในแอป ทั้งลิงก์แบบ path (`../03_wiki/x.md`, โฟลเดอร์, `#หัวข้อ`) และ `[[ชื่อโน้ต]]` / `[[ชื่อโน้ต|ข้อความ]]` แบบ Obsidian · **Ctrl+คลิก** = เปิดใน GitLab
  · ลิงก์สีแดงขีดจุด = หาไฟล์ไม่เจอ · รูปในโน้ตแสดงได้ · ปุ่ม Back ของ browser ใช้ย้อน และ URL ของแต่ละโน้ตแชร์ / bookmark ได้
- ช่องค้นหา: พิมพ์ = กรองชื่อไฟล์ · **Enter** = ค้นข้อความในโน้ตทั้ง vault (GitLab ให้ผลสูงสุด 100 บรรทัด ถ้าชนเพดานจะบอกให้ค้นให้แคบลง)
- แผนภาพ mermaid ยังแสดงเป็นโค้ด · อ่านอย่างเดียว ไม่แก้อะไรใน vault — token แบบ `read_api` ก็พอ
- **ลิงก์กับหน้าอื่น:**
  - ปุ่ม 📖 ข้าง ⚙ ของแท็บบน Pipelines / My work = เปิด vault ของแท็บนั้น (Ctrl+คลิก = เปิด repo vault ใน GitLab)
    — แอปเดาจากชื่อให้ก่อน (แท็บ `my-group/orders` → `orders-vault`) เปลี่ยนได้ที่ ⚙ ของแท็บ → **Wiki vault** (Auto / เลือกเอง / None)
  - แผงข้าง issue มีส่วน **Vault notes** = ไฟล์ issue + blueprint ใน vault ที่อ้างถึง issue นี้ (หาจาก URL ของ issue ในหัวไฟล์ `tracker_url` ค้นทุก vault ที่ติ๊ก
    เริ่มจาก vault ของแท็บนั้น) · ป้าย "matched by file name" = เจอจากชื่อไฟล์ที่ขึ้นต้นด้วยเลข issue (ไม่มี URL ในไฟล์) · คลิก = เปิดในหน้า Wiki พร้อมปุ่ม **← Back to #เลข** กลับมาที่ issue
  - โน้ตที่มี `tracker_url` ของ issue จะมีปุ่ม **Open #เลข in My work** (ถ้า issue ไม่อยู่บน My work เช่นปิดไปแล้ว ปุ่มจะเป็น **Open #เลข in GitLab ↗** แทน)
  - ลิงก์ issue ในโน้ตที่มีป้าย **My work** ต่อท้าย = คลิกแล้วเปิดแผงข้างของ issue นั้นในแอป (Ctrl+คลิก = เปิดใน GitLab) · ปุ่ม Back ของ browser พากลับมาที่โน้ต

## กระดิ่ง (Inbox) มุมขวาบน

- รวม To-Do list ของ GitLab มาไว้ในแอป: มีคน **assign** ให้เรา, **@mention**, ขอให้ **review**, pipeline ของเรา fail, MR merge ไม่ได้
- บวกอีกอย่างที่ GitLab ไม่มี To-Do ให้: issue ของเราถูกคนอื่น **ย้ายสถานะ** (เช่น QA ตีกลับ) — การย้ายเองในแอปจะไม่เด้ง
- เลขแดง = ของใหม่ตั้งแต่เปิดกระดิ่งครั้งก่อน · คลิกรายการ = เปิด issue ในแผงด้านข้าง (Ctrl+คลิก = เปิดใน GitLab)
- **✓ Done / Mark all done** = mark done ใน GitLab จริง (ต้องใช้ token สิทธิ์ `api`) · ติ๊ก **Desktop alert** เพื่อแจ้งเตือนบน desktop ตอนแอปเปิดอยู่

## ก่อนใช้

1. ต้องเข้า GitLab ของตัวเองได้จากเครื่องนี้ (ต่อ VPN ถ้าจำเป็น)
2. สร้าง GitLab personal access token ของตัวเอง — GitLab → รูปโปรไฟล์ → **Edit profile → Access tokens → Add new token**
   - **`read_api`** — พอสำหรับดูอย่างเดียว (ทุกหน้า) ปุ่มแก้ issue จะซ่อนไว้
   - **`api`** (แทน `read_api`) — ถ้าอยากย้ายสถานะ / แก้ label / comment จากหน้า My work
   - **`read_user`** — ถ้าอยากได้แจ้งเตือน "My pipelines"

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
2. **Environment columns** (default ของทุกแท็บ) — prefix ของ tag เรียงตามลำดับการ deploy เช่น `staging, prod` แต่ละแท็บตั้งของตัวเองได้จาก ⚙ ข้างแท็บ
   (tag `staging-1.4.2` จะไปอยู่คอลัมน์ staging เวอร์ชัน 1.4.2)
3. **DEV deploy job** — ชื่อ job ที่ deploy ขึ้น DEV (เช่น `deploy_dev`) ทุก pipeline ที่รัน job นี้ (main, development, branch, MR) รวมอยู่ในคอลัมน์ DEV ช่องเดียว แสดงอันล่าสุด คลิกช่องเพื่อดู deploy ก่อนหน้า ใส่หลายชื่อได้โดยคั่นด้วย comma (เช่น `deploy_dev, deploy-dev`) job แบบ `parallel: matrix` (`deploy_dev: [...]`) นับรวมให้เอง ปล่อยว่างจะได้คอลัมน์ main แทน (ใช้ default branch ของแต่ละ repo ไม่จำเป็นต้องชื่อ main)
4. **Token** — วาง token แล้วกด **Check & save** ถ้าสิทธิ์ไม่พอจะบอกว่าขาด scope อะไร (และบอกถ้าเป็นแบบอ่านอย่างเดียว)
5. **Repositories** — เพิ่ม group (ได้ทุก repo ข้างใน) หรือ project เดี่ยว วาง path หรือ URL ของ GitLab ได้เลย — runner บนหน้า Runners มาจากรายการนี้ด้วย · repo ย้ายที่: กด ✎ แล้วใส่ path ใหม่ ค่าของแท็บ (ชื่อ, env columns, DEV job, copy, vault) ยังอยู่ครบ
6. **Issues** — group / project ที่จะดึง issue มาไว้หน้า My work (แต่ละอันเป็นหนึ่งแท็บ)
7. **Wiki** (ไม่บังคับ) — group ที่เก็บ vault ของแต่ละ product แล้ว **Choose vaults…** เลือกตัวที่จะแสดง
8. **Hidden repos** — ซ่อน repo ที่ไม่ใช้ ใช้ `*` แทนอะไรก็ได้ เช่น `*legacy*`

ค่าตั้งทั้งหมด (รวม token) เก็บอยู่ในเครื่องที่ `~/.pipeline-board/config.json` เท่านั้น ไม่ถูกส่งไปที่ไหนนอกจาก GitLab ที่ตั้งไว้
ข้อมูลล่าสุดของ board เก็บไว้ที่ `~/.pipeline-board/snapshot.json` เพื่อให้เปิดหน้าแล้วขึ้นทันที (แม้เพิ่งเปิดแอป) แล้วค่อยอัปเดตตามหลัง — ดูเวลา "updated" มุมขวาบนว่าข้อมูลล่าสุดเมื่อไร
และมีแค่หน้า board บนเครื่องนี้เท่านั้นที่สั่งงานผ่าน server ได้ — เว็บอื่นที่เปิดอยู่ส่งคำสั่งมาแทนไม่ได้

## สำหรับนักพัฒนา

- รันจาก source: ต้องมี [Node.js](https://nodejs.org) 18+ แล้ว `node server.js --open`
  (Windows: `run-hidden.vbs` รันแบบไม่มีหน้าต่าง) ตั้ง `PORT=8091` เพื่อรันอีกตัวคู่กับตัวที่ใช้อยู่ตอนทดสอบ
- Build โปรแกรมสำเร็จรูป: ต้องมี [Bun](https://bun.sh) (หรือ `npx bun`) แล้ว `bun build.js` → ได้ `dist/PipelineBoard-windows.zip` และ `dist/PipelineBoard-mac.zip`
- ไฟล์: `server.js` (ดึงข้อมูล GitLab ผ่าน REST + GraphQL และ API ของหน้าเว็บ), `index.html` (หน้าเว็บทั้งหมด ทั้ง 4 หน้า รวม markdown renderer ของหน้า Wiki), `app.js` (entry ของตัว build)
- หน้าเว็บไม่รอ GitLab: server ตอบด้วยข้อมูลรอบล่าสุดทันทีแล้วดึงรอบใหม่เบื้องหลัง (มีแค่ตอนยังไม่เคยมีข้อมูลเลยที่ต้องรอ) และเก็บ jobs ของ pipeline ที่จบแล้วลง snapshot ทำให้รอบแรกหลังเปิดแอปเหลือ ~12 วินาทีจาก ~50
- ภาระต่อ GitLab: board ทั้งหมดดึงรอบเดียวทุก 10 วินาทีไม่ว่าเปิดกี่แท็บ, issue และ To-Do ทุก 1 นาที, MR ที่ผูกกับ issue ของเราทุก 5 นาที, รายละเอียด runner ทุก 10 นาที — การเขียนเกิดเฉพาะตอนกดเองเท่านั้น
- Wiki ไม่อยู่ในรอบ 10 วินาที: ดึงเฉพาะ vault ที่ติ๊กและเฉพาะตอนเปิดดู — รายชื่อ repo ใน group ทุก 1 ชม., เช็ค commit ล่าสุดของ vault ทุก 10 นาที (ดึงรายการไฟล์ใหม่เฉพาะเมื่อมี commit ใหม่), เนื้อไฟล์ cache ตาม blob sha (ไม่ดึงซ้ำ), ค้นหาเฉพาะตอนกด Enter, Vault notes ของ issue ค้น 2 ครั้งต่อ vault เมื่อเปิดแผงค้างไว้ครึ่งวินาที (ทีละ 4 vault, จำผลไว้ 10 นาที)
- `/api/wiki/*` อ่านได้เฉพาะไฟล์ที่อยู่ในรายการไฟล์ของ vault ที่ติ๊กไว้ (ระบุด้วย project id + blob sha ไม่ใช่ path ที่หน้าเว็บส่งมา) และส่งรูปได้แค่ png/jpg/gif/webp
