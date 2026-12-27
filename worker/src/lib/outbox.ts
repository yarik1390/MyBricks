// Emails, pushes and Discord messages started by a scheduled job. Cloudflare
// cancels whatever is still in flight once the job's promise resolves, so a job
// must flush its outbox before it returns: the Sunday digest used to lose the
// last member's email and push that way. A failed message never fails the job.
export class Outbox {
  private emails: Promise<unknown> = Promise.resolve();
  private others: Promise<unknown>[] = [];

  /** Queue an email. Sent one after another: Resend refuses bursts (HTTP 429). */
  email(send: () => Promise<unknown>): void {
    this.emails = this.emails.then(send).catch(() => {});
  }

  /** Track a message that is already on its way. */
  add(message: Promise<unknown>): void {
    this.others.push(message.catch(() => {}));
  }

  async flush(): Promise<void> {
    await Promise.all([this.emails, ...this.others]);
  }
}
