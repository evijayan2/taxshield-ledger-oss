# TaxShield Ledger — User Guide (Foolproof Edition)

This guide shows how to use TaxShield Ledger from start to finish.
Follow the steps in order. The app enforces safety checks at each step.

---

## ⚠️ Prerequisites: Account & Membership Safety

**You must have an ACTIVE membership to use the ledger.**

- The app only allows authenticated users with `membership.status === 'ACTIVE'`.
- If you are Deactivated, your session will be revoked and you will be logged out.
- Each session is bound to one company (`companyId`). You cannot access another company's data.
- **Never share your login credentials.** Each user must have their own ACTIVE membership.

---

## 1. Start the Application

Do these steps one time before you use the tool.

1. Install the packages: `pnpm install`
2. Copy `.env.example` to `.env`. Set `DATABASE_URL` and `TIN_ENCRYPTION_KEY`.
3. Apply the database migrations: `pnpm prisma:migrate`
4. Seed the database: `pnpm prisma:seed`
5. Start the TaxPack server in a second terminal: `pnpm taxpack`
6. Sync the tax rules into the database: `pnpm taxpack:sync`
7. Start the app: `pnpm dev`
8. Open `http://localhost:3000` in your browser.

> **Note:** TaxShield Ledger does not hardcode tax rates. It reads all rates from active tax rules. If a rule for your state is missing or not active, a payroll run stops and shows an error.

---

## 2. Set Up the Company

Use this step on the first launch to create your company and owner account.

### 2.1 Create the company record

The first screen shows the **Register Your Company** wizard.

1. Enter the **Company Legal Name**.
2. Enter the **Federal EIN** (for example `12-3456789`).
3. Enter the **State Tax ID** (optional).
4. Enter the **Company Contact Email**. This becomes the default owner email.
5. Enter the **Street Address**, **City**, **Supported State**, and **ZIP Code**.
6. Select the **Payroll Schedule**: Bi-Weekly, Weekly, Semi-Monthly, or Monthly.
7. Select the **Tax Filing Schedule**: Monthly, Quarterly, Semi-Monthly, or Annually.
8. Click **Next: Set Owner Password**.

### 2.2 Create the owner account

1. Check the **Managing Owner Email Address**.
2. Enter the **Owner Display Name**.
3. Enter and confirm the **owner password**.
4. Submit the form. The app logs you in as the managing owner.

### 2.3 Set up the tax year

The **Company Setup** drawer opens in 2 steps.

1. **Step 1** shows the company details. Check them and click **Next: Tax Year Setup**.
2. **Step 2** sets the first tax year. Enter the **Initial Operating Tax Year** and select the **Tax Classification**:
   - Single-Member Disregarded LLC
   - S-Corporation Election
   - Multi-Member Partnership
3. Click **Complete Setup & Activate Ledger**.

### 2.4 (Later) Change company details

1. Open **Settings → Company Profile & Setup**.
2. Change the fields you need, then click **Save**.
3. To connect bank payments, enter your **Mercury API key** and click to test the connection.
4. To change the pay schedule, open **Workforce & Payroll → Payroll Calendar → Schedule Settings**, then click **Save & Regenerate Calendar**.

---

## 3. Set Up an Employee

Use the **Staff & Onboarding** page to add each W-2 employee.

1. Open **Workforce & Payroll → Staff & Onboarding**.
2. Click **Add New Staff**.
3. Fill in the tabs of the **Add New Staff Member** drawer:

   | Tab | What to enter |
   |---|---|
   | **Personal & Contact** | First and last name, email, phone, SSN, address, residence state |
   | **Compensation** | Employment type (W-2 Hourly, W-2 Salary, 1099 Contractor), pay rate, bank routing and account number |
   | **State & Local Tax** | Work state, local tax jurisdiction, PA PSD code (if the employee lives or works in PA) |
   | **IRS Form W-4** | Filing status, dependents, extra withholding |

4. Keep the **Send Employee Portal Email Invitation** box checked. The employee gets a link to set a password.
5. Click **Create Staff Member**.

> **Critical Safety Rules:**
> - An employee with an address in a different state resolves the correct state and local rules. For example, a DE company with a PA resident employee.
> - You can turn an employee on or off later with the active switch on the roster. **Inactive staff stay in history but do not get pay.** Their sessions are revoked immediately.
> - 1099 contractors are managed from **Workforce & Payroll → Contractor 1099 Hub**.
> - **When adding a new contractor, you must first save the contractor record, then invite them for W-9.** Do not invite before saving, or the invite will fail (the contractor won't exist in the DB yet).

---

## 4. Enable Timesheets

Timesheets record daily hours. Payroll uses approved timesheets to fill hours.

### 4.1 Set the timesheet cut-off

1. Open **Workforce & Payroll → Payroll Calendar**.
2. Click **Schedule Settings**.
3. Set the **Timesheet Submission Cutoff (Days After Period End)**. This is the number of days after the period ends before entries lock.
4. Choose the **Weekend & Federal Holiday Adjustment Rule**.
5. Click **Save & Regenerate Calendar**.
6. Click **Publish Calendar (year)** to make the schedule active for the team.

### 4.2 Log timesheets

An owner or manager can log time for any staff member:

1. Open **Workforce & Payroll → Timesheets Ledger**.
2. Click **Log Single Entry** for one day, or **Bulk Log Range** for many days.
3. Select the employee, date, start and end time, break time, and a description.
4. Click **Save Timesheet**.

Employees log their own time:

1. Open **Employee Portal → My Timesheets**.
2. Add the time entries and submit them.

### 4.3 Approve timesheets

1. In **Timesheets Ledger**, find the entries with status **Submitted**.
2. Click **Approve** for one entry, or **Bulk Approve** for many entries.
3. The status changes to **Approved**. Payroll uses only approved hours.

> **Critical Safety:**
> - After the cut-off date, timesheet editing locks. Future tax years are also locked.
> - **Only Approved timesheets are used in payroll.** Unapproved entries are ignored.

---

## 5. Create an Expense

Record business spending so it counts on your Schedule C and audit trail.

1. Open **Bookkeeping → Expenses & Receipts**.
2. Click **Add Expense**. The **Log New Business Expense** drawer opens.
3. Fill in:
   - **Date** and **Amount**
   - **Payee / Vendor**
   - **Schedule C Line Mapping**
   - **Description / Notes**
   - **Payment Method**: `Company Account` or `Owner Personal (Reimbursable)`
   - **Receipt URL / Image Link**
   - **Tax Deductible Business Expense** check box
4. Click **Save Expense**.

To fill fields from a photo of a receipt:

1. Click **Scan Receipt (OCR)**.
2. Upload the receipt image.
3. The app shows the detected fields. Check and correct each field. The app does not save OCR data until you confirm it.
4. Confirm to save the expense.

For business trips and tolls, use **Bookkeeping → Mileage & Travel**:
- **Log IRS 5-Point Business Trip**: date, driver, origin, destination, purpose, and start and end odometer.
- Log parking and toll expenses from the same page.

---

## 6. Reimburse an Expense

TaxShield Ledger pays approved reimbursements through payroll. The amount is added to net pay and is not taxed under an accountable plan.

### 6.1 Owner reimburses themself

1. Create the expense in **Expenses & Receipts**.
2. Set **Payment Method** to `Owner Personal (Reimbursable)`.
3. Add the owner as a staff member. Then the amount can be paid in the next payroll run.

### 6.2 Employee submits a claim

1. The employee opens **Employee Portal → Expense & Mileage Claims**.
2. Click **New Reimbursement Claim**.
3. Select **Out-of-Pocket Expense** or **Business Mileage**.
4. Enter the date, title, amount (or miles), business purpose, and attach the receipt.
5. Click **Submit**.

### 6.3 Owner approves the claim

1. Open **Bookkeeping → Expenses & Receipts**.
2. Find the **Pending Employee Reimbursement Claims** banner.
3. Click **Approve Claim**, or click **X** to decline.

Approved mileage and travel items (status `APPROVED`, not yet linked to a pay stub) are added to the next payroll run automatically. The pay stub shows each reimbursement on its own line:
- **Mileage Reimbursement**
- **Travel Expenses Reimbursement**

---

## 7. Pay Salary

Use the **Assisted Payroll Engine** to calculate and record pay.

### First-payroll checklist

Before you click **Lock & Generate Pay Stubs**, check that all of these are true:

- [ ] **Company is active.** The company setup is complete and the tax year is active.
- [ ] **Employee is added.** The employee has a W-4, a pay rate, and bank details.
- [ ] **Calendar is published.** The payroll calendar for the tax year is published.
- [ ] **Timesheets are approved.** All timesheet entries for the period show **Approved**.
- [ ] **Tax rules are synced.** `pnpm taxpack:sync` ran and the rules for your state are active.
- [ ] **All employees have ACTIVE membership.** Check the roster; any DEACTIVATED staff will prevent the run.

1. Open **Workforce & Payroll → Assisted Payroll Engine**.
2. Click **Run Pay Period**. The **Execute Assisted Pay Period Run** drawer opens.
3. Check **Period Start**, **Period End**, and **Pay Date**. The app suggests dates from your pay schedule.
4. If approved timesheets exist for the period, the hours fill automatically. You can also:
   - Click **Auto-fill from Approved Timesheets**
   - Type regular and overtime hours by hand
5. Check the live table: Gross, Tax, Reimbursements, and Net Pay for each person.
6. Click **Lock & Generate Pay Stubs**. The run is saved and the pay stubs are created.
7. Pay the salary:
   - Open the run's **Payment Concierge** drawer.
   - Click **Pay via Mercury API** (if a Mercury key is set), or download the **NACHA** file and upload it to your bank.
   - Enter the **ACH reference** for each pay stub to mark it paid.
8. Download or print each pay stub PDF from the pay stub list.

> **Critical Safety:**
> - **Zero hours and zero pay staff are left out of the run.**
> - Payroll runs for future dates or future tax years are locked.
> - **Employees see their pay stubs and W-2 forms in Employee Portal → My Paystubs & W-2s.**
> - **NACHA files only include ACH-eligible stubs.** Paid and Processing stubs are excluded from replacement batches.

---

## 8. Pay Tax

After you run payroll, the withheld taxes become a liability. Pay and record each filing from the **Compliance Calendar**.

1. Open **Tax & Compliance → Compliance Calendar**.
2. In **Scheduled Agency Filings**, click the filing you need:
   - IRS Form 941
   - PA Form REV-1667 (state withholding)
   - PA UC-2 (unemployment)
   - PA Local EIT and LST
   - W-2 / W-3
3. Check the **box mapping table**. It shows the amounts for each box. Use the copy buttons to move the values to your filing.
4. Click **Payment Guide**. The drawer shows the portal and the steps to pay:
   - Federal: **IRS EFTPS** (`https://www.eftps.gov`)
   - Pennsylvania: **PA myPATH** (`https://mypath.pa.gov`)
5. Pay on the government portal.
6. Return to the drawer. Enter the **confirmation number** from the portal.
7. Click **Mark Paid & Filed**. The payment is recorded and added to the audit trail. The filing locks so it cannot be paid twice.

You can also download draft forms from the same page:
- **941 Draft PDF**
- **940 Draft PDF**
- **SSA EFW2 (.txt)**
- **Generate W-2 / W-3 PDFs**

> **Critical Safety:**
> - Tax payments and filings for future tax years are locked. A filed return shows `FILED` and a **Filing Lock Active** message.
> - **Do not pay a filing twice.** The system prevents double-payment, but always verify the confirmation number before marking paid.

---

## 9. Other Tools

Use these tools when you need them:

| Task | Where to go |
|---|---|
| Track bank activity | **Bookkeeping → Bank Reconciliation** |
| Find duplicate expenses and check audit score | **Overview → Audit Defense & Readiness** |
| Send invoices and take payments | **Bookkeeping → Invoices & Payments** |
| Pay 1099 contractors and make 1099-NEC forms | **Workforce & Payroll → Contractor 1099 Hub** |
| Give records to your accountant | **Tax & Compliance → Accountant Export** |
| See every change | **Tax & Compliance → Audit Trail Inspector** |
| Add or fix tax rules | **Tax & Compliance → Tax Rules Engine** |

---

## 10. Tips by Role

### Payroll HR

- Show each employee how to log time in the portal on day one.
- Ask staff to submit hours daily.
- Check submitted timesheets every Monday.
- **Only approve entries before the cut-off date.**
- Run one mock payroll before the first live run.
- Keep a one-page checklist at each desk.
- **Verify all employees are ACTIVE before running payroll.**

### CPA (managing the books)

- Tie every step to the audit trail.
- Ask for the source document for each number.
- Review tax deposits against the Compliance Calendar.
- Walk a new hire through one full cycle.
- Write the close steps in a short memo.
- **Confirm no DEACTIVATED members have access.**

### Small LLC owner

- Keep one tool for payroll and tax.
- Set up the company once and reuse it.
- Add each employee only once.
- Log expenses the same day you pay them.
- **Approve timesheets once a week, before the cut-off.**
- Run payroll on a set day each month.
- **Check that all employees have ACTIVE status before paying.**
- Pay taxes from the Compliance Calendar.
- Keep all receipts in one folder.
- Ask your CPA to review once a quarter.

---

## 11. Good to Know

- **Tax rules are data.** Change a rate by adding a new rule version with a source citation. Old calculations stay tied to the old rule version.
- **Future tax year is locked.** You cannot add expenses, log timesheets, run payroll, or file taxes for a year that has not started.
- **Timesheets lock at the cut-off.** Approve timesheets before the cut-off date in **Payroll Calendar**.
- **Audit trail is automatic.** Money, payroll, and tax changes write an audit log entry.
- **Reimbursements are not wages.** Under an accountable plan, approved mileage and travel reimbursements are added to net pay and are not taxed.
- **Sessions are company-bound.** Your login always accesses exactly one company. You cannot accidentally view another company's data.
- **Deactivated members are instantly locked.** Turning off a staff member revokes their session immediately. They cannot log in until reactivated.
- **Bank numbers are masked in the UI.** Full routing/account numbers are never displayed in the browser. They are only used server-side for Mercury/NACHA processing.
- **W-9 invites require a saved contractor.** Use the workflow: Create Staff Member → Save → Invite for W-9. Do not invite before saving.