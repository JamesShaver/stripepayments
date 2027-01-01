<h1 id="resellerclub-and-stripe-gateway-integration-with-cloudflare-workers">Resellerclub and Stripe Gateway Integration
    with Cloudflare Workers</h1>
<p>This repository demonstrates how to integrate <strong>Stripe Payments</strong> with <strong>Cloudflare
        Workers</strong> using <strong>KV storage</strong> for settings and <strong>Worker secrets</strong> for keys, and submitting transactions to
    <strong>Resellerclub</strong>. It includes both the front-end (payment form with Stripe Elements) and back-end logic
    (payment intent creation, checksum generation, and form submission).</p>
<h2 id="features">Features</h2>
<ul>
    <li><strong>Stripe Payment Integration</strong>: Accept payments securely using Stripe&#39;s Payment Elements.</li>
    <li><strong>Checksum Validation</strong>: Secure your transactions by generating and validating checksums using MD5
        hashing.</li>
    <li><strong>Cloudflare Workers</strong>: Serverless backend to handle payments and checksum generation.</li>
    <li><strong>Resellerclub Integration</strong>: Submit payment data to Resellerclub with the required parameters
        after confirming payment.</li>
</ul>
<h2 id="getting-started">Getting Started</h2>
<h3 id="1-fork-the-repository">1. Fork the Repository</h3>
<ol>
    <li>
        <p>Fork this repository to your GitHub account.</p>
    </li>
    <li>
        <p>Clone the repository to your local machine:
            <code>git clone https://github.com/JamesShaver/stripepayments.git</code>
            <code>cd stripepayments</code>
        </p>
    </li>
</ol>
<h3 id="2-set-up-cloudflare-workers">2. Set Up Cloudflare Workers</h3>
<ol>
    <li>
        <p>Install the Cloudflare CLI tool <code>wrangler</code>:
            <code>npm install -g wrangler</code>
        </p>
    </li>
    <li>
        <p>Authenticate <code>wrangler</code> with your Cloudflare account:
            <code>wrangler login</code>
        </p>
    </li>
    <li>
        <p>Create a new Worker project if you don&#39;t have one already:
            <code>wrangler init</code>
        </p>
    </li>
    <li>
        <p>Create a KV namespace with <code>wrangler kv namespace create kv</code>, and put its ID in the included
            <code>wrangler.toml</code> under <code>[[kv_namespaces]]</code>. Keep the rest of that file: the Worker needs
            its Durable Object and rate limit sections.</p>
    </li>
</ol>
<h4 id="settings-and-secrets">Settings and secrets</h4>
<p>Settings are stored in KV:</p>
<pre>wrangler kv key put --binding=kv --remote STRIPE_MODE "test"
wrangler kv key put --binding=kv --remote STRIPE_TEST_PUBLIC "your-stripe-public-key"
wrangler kv key put --binding=kv --remote RC_CURRENCY "usd"</pre>
<p>Secrets are stored as Worker secrets, never in KV. Each command asks for the value, so it doesn&#39;t end up in your
    shell history:</p>
<pre>wrangler secret put STRIPE_TEST_SECRET
wrangler secret put STRIPE_TEST_WEBHOOK_SECRET
wrangler secret put RC_PAYMENT_GATEWAY_KEY
wrangler secret put ALERT_WEBHOOK_URL   # optional, see Alerts</pre>
<p>For <code>STRIPE_TEST_SECRET</code>, use a Stripe <a href="https://docs.stripe.com/keys#create-restricted-api-key">restricted
    key</a> with only <strong>PaymentIntents: Write</strong> and <strong>Charges: Read</strong>.</p>
<h3 id="3-deploy-the-cloudflare-worker">3. Deploy the Cloudflare Worker</h3>
<p>Once you&#39;ve configured the KV storage and set up your <code>wrangler.toml</code>, you can deploy the worker:</p>
<p><code>wrangler deploy</code></p>
<p>This will deploy your Worker to Cloudflare. Make sure to copy the deployed URL, as you will use it in the next steps.
</p>
<h4 id="stripe-webhook">Set up the Stripe webhook</h4>
<p>The webhook is how the Worker learns about payments, declines, refunds and disputes. The Worker refuses to take payments
    until its secret is set.</p>
<ol>
    <li>In the Stripe dashboard, add a webhook endpoint for <code>https://your-worker-address/webhook</code>. Use the same
        mode, test or live, as <code>STRIPE_MODE</code>, and choose the <strong>Snapshot</strong> payload style,
        not Thin. If the event names start with <code>v1.</code>, it is set to Thin.</li>
    <li>Select these events: <code>payment_intent.succeeded</code>, <code>payment_intent.payment_failed</code>,
        <code>charge.refunded</code> and <code>charge.dispute.created</code>.</li>
    <li>Store the endpoint&#39;s signing secret (<code>whsec_...</code>) with
        <code>wrangler secret put STRIPE_TEST_WEBHOOK_SECRET</code>.</li>
</ol>
<h3 id="4-test-integration-with-resellerclub">4. Test Integration with Resellerclub</h3>
<p>You can now test the payment flow in <strong>Resellerclub</strong> by integrating your Worker into the Resellerclub
    platform.</p>
<h4 id="1-set-up-in-resellerclub-">1. <strong>Set up in Resellerclub</strong></h4>
<ul>
    <li>Log in to your <strong>Resellerclub</strong> account and go to the <strong>Payment Gateway Integration</strong>
        section.</li>
    <li>Enter the following details and save your changes by clicking Submit:</li>
    <li>Add your Cloudflare Worker URL followed by <code>/pay</code> as the endpoint for handling payments
        (e.g. <code>https://pay.example.com/pay</code>).
        <ul>
            <li><strong>Gateway Name:</strong> This is the heading for your Payment Gateway and it will be displayed to
                your Customers / Sub-Resellers on the Payment page within a dropdown of options. You could add for
                example &quot;Stripe Payments&quot;, or &quot;VISA/MasterCard/AMEX&quot; in order to signify that your
                Customer / Sub-Reseller can pay using those modes if they select this particular option.</li>
            <li><strong>Gateway URL:</strong> This is the URL on your Cloudflare Worker to which we will redirect the
                Customer / Sub-Reseller. This is explained in detail further ahead. Currently, simply fill in some URL.
                We will change this later to the correct URL.</li>
            <li><strong>Payment Gateway Access Level for Customers / Sub-Resellers:</strong> Select appropriate Access
                Levels for your Customers / Sub-Resellers.
                <img src="https://raw.githubusercontent.com/JamesShaver/stripepayments/master/screenshots/CustomPaymentSettings.png"
                    alt="Custom Payment Settings">
            </li>
        </ul>
    </li>
</ul>
<h4 id="2-test-payment-flow-">2. <strong>Test Payment Flow</strong></h4>
<p>Once the integration is set up in Resellerclub:</p>
<ul>
    <li>Perform a test transaction by making a payment.</li>
    <li>The transaction will redirect to the Worker, where the payment is processed via <strong>Stripe</strong>.</li>
    <li>After the payment is confirmed, the Worker will generate the checksum and redirect the user back to
        Resellerclub.</li>
</ul>
<h4 id="going-live">3. <strong>Go live</strong></h4>
<p>Keep the gateway hidden from customers until the last step. In <code>test</code> mode, test cards add real credit in
    Resellerclub.</p>
<ol>
    <li>In Stripe&#39;s live mode, create a second webhook endpoint with the same address, the same four events and the
        <strong>Snapshot</strong> payload style. It has its own signing secret.</li>
    <li>Save the live values, all from the same Stripe account:
<pre>wrangler kv key put --binding=kv --remote STRIPE_LIVE_PUBLIC "pk_live_..."
wrangler secret put STRIPE_LIVE_SECRET
wrangler secret put STRIPE_LIVE_WEBHOOK_SECRET</pre></li>
    <li>Switch over, and wait about a minute: <code>wrangler kv key put --binding=kv --remote STRIPE_MODE live</code></li>
    <li>Make a small payment with your own card, then refund it in Stripe. On the webhook&#39;s page in Stripe,
        <code>payment_intent.succeeded</code> and <code>charge.refunded</code> must both show <code>200</code>. Payments work even
        when the webhook doesn&#39;t, but you would get no alerts.</li>
    <li>Remove the credit in Resellerclub, then show the gateway to customers.</li>
</ol>
<h3 id="5-local-development">5. Test locally</h3>
<p>You can test everything except the return to Resellerclub on your own computer, without deploying. You need a Stripe
    account in test mode and the <a href="https://docs.stripe.com/cli/install">Stripe CLI</a>. Run every command from the
    project folder.</p>
<ol>
    <li>Install the dependencies and add local settings. <code>--local</code> keeps them on your computer:
<pre>npm ci
npx wrangler kv key put --binding=kv --local STRIPE_MODE test
npx wrangler kv key put --binding=kv --local STRIPE_TEST_PUBLIC "pk_test_..."
npx wrangler kv key put --binding=kv --local RC_CURRENCY usd</pre></li>
    <li>Forward Stripe&#39;s events to your computer, and leave this running. The quotes are needed in PowerShell:
<pre>stripe login
stripe listen --events "payment_intent.succeeded,payment_intent.payment_failed,charge.refunded,charge.dispute.created" --forward-to http://127.0.0.1:8787/webhook</pre></li>
    <li>Create a file named <code>.dev.vars</code>, which git ignores. Use the <code>whsec_...</code> value printed in the
        previous step, and test keys only:
<pre>STRIPE_TEST_SECRET=sk_test_...
STRIPE_TEST_WEBHOOK_SECRET=whsec_...
RC_PAYMENT_GATEWAY_KEY=local-test-key</pre></li>
    <li>In a second terminal, run <code>npx wrangler dev</code>. Restart it whenever you change <code>.dev.vars</code>.</li>
    <li>In a third terminal, run <code>npm run test-link</code> and open the link it prints. It is signed with the key in
        <code>.dev.vars</code>, and each link is a new order. After payment, httpbin.org stands in for Resellerclub and shows
        what it would have received. The Worker only accepts that address on localhost in test mode.</li>
</ol>
<p>Use any future expiry date and any CVC:</p>
<table>
    <tr><th>Test</th><th>How</th><th>Expected</th></tr>
    <tr><td>Payment</td><td><code>4242 4242 4242 4242</code></td><td>httpbin shows <code>&quot;status&quot;: &quot;Y&quot;</code></td></tr>
    <tr><td>Decline</td><td><code>4000 0000 0000 0002</code></td><td>An error, and you can try again</td></tr>
    <tr><td>3D Secure</td><td><code>4000 0000 0000 3220</code></td><td>A pop-up, then success</td></tr>
    <tr><td>Dispute</td><td><code>4000 0000 0000 0259</code></td><td><code>payment_disputed</code> in the <code>wrangler dev</code> terminal</td></tr>
    <tr><td>Refund</td><td>Refund a finished payment in the Stripe dashboard</td><td><code>refunded_after_report</code>, and the link is refused when reopened</td></tr>
    <tr><td>Missed payment</td><td>Block <code>/complete</code> in the browser&#39;s developer tools, pay, and wait 15 minutes</td><td><code>paid_not_reported</code></td></tr>
</table>
<p>If something doesn&#39;t work:</p>
<ul>
    <li><strong>Missing entry-point:</strong> you are not in the project folder.</li>
    <li><strong>Invalid request signature:</strong> <code>.dev.vars</code> changed after <code>wrangler dev</code> started, or
        after the link was made.</li>
    <li><strong>No <code>POST /webhook</code> lines:</strong> <code>stripe listen</code> is not running, or is signed in to a
        different Stripe account from your secret key.</li>
    <li><strong><code>webhook_rejected</code>:</strong> the <code>whsec_...</code> value is not the one
        <code>stripe listen</code> printed.</li>
</ul>

<h3 id="6-optional-setup-a-subdomain-pointing-to-your-worker">6. (Optional) Setup a subdomain pointing to your worker</h3>
<p>Custom Domains can be attached to your Worker via the <a target="_NEW" href="https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#set-up-a-custom-domain-in-the-dashboard">Cloudflare dashboard</a>, <a target="_NEW" href="https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#set-up-a-custom-domain-in-your-wranglertoml">Wrangler</a> or the <a target="_NEW" href="https://developers.cloudflare.com/api/operations/worker-domain-list-domains">API</a>.</p>
<p>A CNAME (Canonical Name) record is used to create an alias for a domain name. It essentially points a subdomain to
    another domain or subdomain. While this step is optional, it does provide peace of mind to your customers that your
    payment platform is reputable.</p>


<h4>Set up a Custom Domain in the dashboard</h4>
<p>To set up a Custom Domain in the dashboard:</p>
<ol>
<li>Log in to the <a href="https://dash.cloudflare.com" target="_blank" rel="noopener">Cloudflare dashboard<span> ↗</span></a> and select your account.</li>
<li>Select <strong>Workers &amp; Pages</strong> and in <strong>Overview</strong>, select your Worker.</li>
<li>Go to <strong>Settings</strong> &gt; <strong>Triggers</strong> &gt; <strong>Custom Domains</strong> &gt; <strong>Add Custom Domain</strong>.</li>
<li>Enter the domain you want to configure for your Worker.</li>
<li>Select <strong>Add Custom Domain</strong>.</li>
</ol>
<p>After you have added the domain or subdomain, Cloudflare will create a new DNS record for you. You can add multiple Custom Domains.</p>
<h4>Set up a Custom Domain in your <code>wrangler.toml</code></h4>
<p>To configure a Custom Domain in your <code dir="auto">wrangler.toml</code>, add the <code dir="auto">custom_domain=true</code> option on each pattern under <code dir="auto">routes</code>. For example, to configure a Custom Domain:</p>
<pre>
routes = [
  { pattern = "shop.example.com", custom_domain = true }
]
</pre>
<p>To configure multiple Custom Domains:</p>
<pre>
routes = [
  { pattern = "shop.example.com", custom_domain = true },
  { pattern = "shop-two.example.com", custom_domain = true }
]
</pre>


<h2 id="configuration">Configuration</h2>
<p>Settings, in KV storage. All are required. (Optional settings are described under
    <a href="#branding">Branding</a> and <a href="#alerts">Alerts</a>.)</p>
<ul>
    <li><code>STRIPE_MODE</code>: <code>test</code> or <code>live</code>. The Worker refuses to run if the Stripe keys don&#39;t match, and
        never reports a test payment as real while in <code>live</code> mode. Do not offer the gateway to real customers in
        <code>test</code> mode.</li>
    <li><code>STRIPE_TEST_PUBLIC</code>: Your Stripe public key.</li>
    <li><code>RC_CURRENCY</code>: The ISO currency code your Resellerclub selling amounts are in (e.g. <code>usd</code>). Resellerclub does
        not sign the currency, so only offer this gateway for that one currency.</li>
</ul>
<p>The Worker only sends customers back to <code>payments.foundationapi.com</code> (customer payments) and
    <code>manage.resellerclub.com</code> (sub-reseller payments), the addresses Resellerclub used in our testing on
    2026-12-29. If a payment page says <strong>Invalid redirect URL</strong>, the Worker&#39;s log shows the refused address as
    <code>redirect_host_rejected</code>. Check with Resellerclub that the address is theirs before adding it to
    <code>REDIRECT_HOSTS</code> in <code>src/worker.js</code>.</p>
<p>Secrets, set with <code>wrangler secret put</code>:</p>
<ul>
    <li><code>STRIPE_TEST_SECRET</code>: Your Stripe secret or restricted key.</li>
    <li><code>STRIPE_TEST_WEBHOOK_SECRET</code>: The signing secret of your Stripe webhook endpoint.</li>
    <li><code>RC_PAYMENT_GATEWAY_KEY</code>: The Resellerclub payment gateway key.</li>
    <li><code>ALERT_WEBHOOK_URL</code>: (optional): A Slack-compatible incoming webhook URL that receives alerts. See
        <a href="#alerts">Alerts</a>.</li>
</ul>
<p>In <code>live</code> mode, the three Stripe values are read from <code>STRIPE_LIVE_PUBLIC</code>,
    <code>STRIPE_LIVE_SECRET</code> and <code>STRIPE_LIVE_WEBHOOK_SECRET</code> instead.</p>
<h2 id="branding">Branding</h2>
<p>You can make the payment page match your site with the optional <code>BRANDING</code> setting. Changes apply without
    redeploying, usually within a minute.</p>
<ol>
    <li>Copy <code>branding.example.json</code>, or <code>branding.night.example.json</code> for a dark page, to
        <code>branding.json</code> and edit it. The Worker doesn&#39;t read these files, only what you upload. Git ignores
        <code>branding.json</code>, so updates to this project won&#39;t conflict with it.</li>
    <li>Check it: <code>npm run check-branding -- branding.json</code></li>
    <li>Upload it: <code>wrangler kv key put --binding=kv --remote BRANDING --path branding.json</code></li>
</ol>
<p>To try it locally first, upload it with <code>--local</code> instead of <code>--remote</code> and open a new link from
    <code>npm run test-link</code>. To go back to the default look, delete it:
    <code>wrangler kv key delete --binding=kv --remote BRANDING</code></p>
<p>Every value is optional:</p>
<table>
    <tr><th>Setting</th><th>What it does</th></tr>
    <tr><td><code>businessName</code></td><td>Your name, shown in the header and browser tab. Up to 60 characters.</td></tr>
    <tr><td><code>logoUrl</code></td><td>A logo to show instead of the name. Use the direct <code>https</code> address of an image, without redirects.</td></tr>
    <tr><td><code>supportUrl</code></td><td>Adds a &quot;Need help?&quot; link. An <code>https</code> or <code>mailto:</code> address.</td></tr>
    <tr><td><code>buttonText</code></td><td>The payment button text. Up to 40 characters.</td></tr>
    <tr><td><code>pageBackground, cardBackground, headerBackground</code></td><td>Hex colours for our part of the page. The header uses <code>colorPrimary</code> unless you set it.</td></tr>
    <tr><td><code>fonts</code></td><td>Up to 8 custom fonts, see below.</td></tr>
    <tr><td><code>appearance</code></td><td>Stripe&#39;s own <a href="https://docs.stripe.com/elements/appearance-api">Appearance API</a> format: <code>theme</code> (<code>stripe</code>, <code>flat</code> or <code>night</code>), <code>inputs</code>, <code>labels</code>, <code>variables</code> and <code>rules</code>.</td></tr>
</table>
<p>The header, button and text around Stripe&#39;s card fields reuse <code>colorPrimary</code>, <code>colorText</code>,
    <code>fontFamily</code>, <code>fontSizeBase</code>, <code>borderRadius</code>, <code>buttonColorBackground</code>,
    <code>buttonColorText</code> and <code>buttonBorderRadius</code> from <code>appearance.variables</code>. Write colours
    as hex and sizes in <code>px</code>, <code>rem</code> or <code>em</code>. <code>rules</code> only affect Stripe&#39;s
    fields.</p>
<p>Colours you set always override the theme. When you switch to <code>night</code>, remove light colours such as
    <code>cardBackground</code>, <code>pageBackground</code> and <code>colorText</code>, or replace them with dark-theme
    ones.</p>
<h3 id="branding-fonts">Custom fonts</h3>
<p>Add the font to <code>fonts</code>, then name it in <code>fontFamily</code>. There are three ways to add one:</p>
<pre>"fonts": [
  { "cssSrc": "https://fonts.googleapis.com/css2?family=Inter:wght@400;600" },
  { "cssSrc": "https://cdn.jsdelivr.net/npm/@fontsource/inter@5.0.0/400.css", "integrity": "sha384-..." },
  { "family": "Brand Sans", "src": "url(https://www.example.com/brand.woff2)", "weight": "400" }
]</pre>
<ul>
    <li><strong>Google Fonts:</strong> use the stylesheet link. It needs no hash, because Google varies the file per
        browser.</li>
    <li><strong>A stylesheet from any other site</strong>, such as jsDelivr, cdnjs or your own: link to an exact version and
        add an <code>integrity</code> hash. The browser then refuses the file if it ever changes, which matters because a
        stylesheet can alter anything on the payment page. Leave the hash out and <code>npm run check-branding</code> tells
        you what to add. The font files must be on the same site as the stylesheet.</li>
    <li><strong>A font file:</strong> link to it directly, from a CDN or your own site. Add one entry per weight.</li>
</ul>
<p>Things to know about fonts:</p>
<ul>
    <li>Your customers&#39; browsers contact whichever site hosts the font, which may matter for your privacy policy.</li>
    <li>If you host the files yourself, the server must send <code>Access-Control-Allow-Origin: *</code>.</li>
    <li>If the font works in the header but not in Stripe&#39;s card fields, look for <code>Failed to load CSS file</code> in
        the browser console. Stripe refuses some stylesheets that browsers accept, for example ones with
        <code>text-rendering</code> inside <code>@font-face</code>. Link to the font files directly instead.</li>
</ul>
<p>A mistake in the branding never stops payments. Invalid values are left out and logged as
    <code>branding_invalid</code>.</p>
<h2 id="alerts">Alerts</h2>
<p>Alerts tell you when a payment needs your attention, such as a customer who paid but got nothing. They are always written
    to the Worker&#39;s logs. You can also have them sent by email, to Slack, or both. This is optional, but without it you have
    to check the logs yourself.</p>
<h3 id="alerts-email">Email (optional)</h3>
<p>Email is sent by <a href="https://developers.cloudflare.com/email-service/">Cloudflare Email Service</a>, so there is no other
    account or API key. You need a domain that uses Cloudflare DNS. Sending to your own verified address is free, including on
    the Workers Free plan.</p>
<ol>
    <li>In the Cloudflare dashboard, go to <strong>Compute &gt; Email Service &gt; Email Sending</strong>, select
        <strong>Onboard Domain</strong> and enter a <strong>subdomain used only for alerts</strong>, such as
        <code>alerts.example.com</code>. Cloudflare adds the DNS records to that subdomain, so your regular email isn&#39;t
        affected.</li>
    <li>Go to <strong>Compute &gt; Email Service &gt; Email Routing &gt; Destination Addresses</strong>, add the address that
        should receive alerts, and select the link in the email Cloudflare sends you. This is separate from step 1, which
        only covers the address alerts come from. You don&#39;t need any routing rules. If your domain already receives
        email somewhere else, don&#39;t let Cloudflare replace its MX records.</li>
    <li>Set both addresses. <code>ALERT_EMAIL_FROM</code> can be any address on exactly the subdomain from step 1, and
        doesn&#39;t need a mailbox:
<pre>wrangler kv key put --binding=kv --remote ALERT_EMAIL_TO "you@example.com"
wrangler kv key put --binding=kv --remote ALERT_EMAIL_FROM "payments@alerts.example.com"</pre></li>
    <li>In <code>wrangler.toml</code>, remove the <code># </code> in front of <code>[[send_email]]</code> and
        <code>name = &quot;ALERT_EMAIL&quot;</code>, then run <code>wrangler deploy</code>.</li>
    <li>Test it: with <code>STRIPE_MODE</code> set to <code>test</code>, pay with the dispute card
        <code>4000 0000 0000 0259</code>. The subject of the email starts with <code>[TEST]</code>.</li>
</ol>
<p>To try it with <code>wrangler dev</code>, you only need steps 3 and 4, with <code>--local</code> instead of
    <code>--remote</code> and without deploying. Emails are then printed in the
    terminal instead of being sent.</p>
<h3 id="alerts-slack">Slack (optional)</h3>
<p>Create an <a href="https://api.slack.com/messaging/webhooks">incoming webhook</a> and store its URL with
    <code>wrangler secret put ALERT_WEBHOOK_URL</code>. Other services that accept Slack&#39;s format also work.</p>
<h3 id="alerts-list">What you are told about</h3>
<p>Resellerclub is told about a payment by the customer&#39;s browser, so some situations need you to act:</p>
<ul>
    <li><code>paid_not_reported</code>: A customer paid but didn&#39;t return to Resellerclub within 15 minutes. Ask them to
        reopen their payment link within 7 days, which finishes the order without charging them again. Or approve that same
        transaction in Resellerclub yourself, or refund it. Don&#39;t add the funds separately: the customer could still
        finish the order and be credited twice.</li>
    <li><code>refunded_after_report</code>: A payment was refunded after Resellerclub was told it was paid. Reverse it in
        Resellerclub too.</li>
    <li><code>payment_disputed</code>: A customer disputed a payment. Respond in the Stripe dashboard, and don&#39;t approve the
        order in Resellerclub until the dispute is settled.</li>
</ul>
<p>If every method you set up fails, the Worker tries again later.</p>
<h3 id="alerts-troubleshooting">If an alert doesn&#39;t arrive</h3>
<p>Run <code>wrangler tail</code>, then resend the <code>charge.dispute.created</code> event from your webhook&#39;s page in the
    Stripe dashboard, which needs no new payment. Look for <code>alert_delivery_failed</code> and its
    <code>reason</code>:</p>
<table>
    <tr><th>Reason</th><th>Fix</th></tr>
    <tr><td><code>send_email is not enabled in wrangler.toml</code></td><td>Do step 4, including the deploy.</td></tr>
    <tr><td><code>... is not set</code> or <code>... is not a valid address</code></td><td>Save that setting again as one plain address, without a name.</td></tr>
    <tr><td><code>E_RECIPIENT_PLAN_RESTRICTED</code></td><td>Verify the receiving address (step 2).</td></tr>
    <tr><td><code>E_SENDER_DOMAIN_NOT_AVAILABLE</code></td><td><code>ALERT_EMAIL_FROM</code> is not on the subdomain from step 1.</td></tr>
    <tr><td>No <code>alert_delivery_failed</code></td><td>Check that <code>ALERT_EMAIL_TO</code> is set and that <code>ALERT_EMAIL_FROM</code> is on
        exactly the subdomain from step 1. Then check your spam folder and the Activity log under Email Sending.</td></tr>
</table>

<h2 id="security">Security</h2>
<ul>
    <li>Incoming requests must carry a valid Resellerclub checksum; unsigned or tampered requests are rejected.</li>
    <li>Payment status is never trusted from the browser. After payment, the Worker retrieves the PaymentIntent from Stripe,
        confirms it succeeded for the expected amount and currency, and only then generates the response checksum.</li>
    <li>Refunded and disputed payments are never reported as paid.</li>
    <li>Each Resellerclub transaction has one payment, recorded in a Durable Object. Reopening a link never charges twice.</li>
    <li>Requests are rate limited per IP address, and a payment is cancelled after 10 declined attempts. Also review your
        <a href="https://dashboard.stripe.com/settings/radar">Stripe Radar rules</a> to block card testing.</li>
    <li>Only card payments are accepted, because they complete on the page.</li>
</ul>
<h3 id="known-limits">Known limits</h3>
<ul>
    <li>Resellerclub&#39;s protocol uses MD5 signatures, which are weak by current standards. Always use the long key
        Resellerclub generates, never one you made up, and replace it regularly.</li>
    <li>Payment links contain the signed order details, so treat them as private. The Worker doesn&#39;t log them.</li>
    <li>Once you have a custom domain, set <code>workers_dev = false</code> in <code>wrangler.toml</code> to turn off the
        public <code>workers.dev</code> address.</li>
</ul>
<h2 id="troubleshooting">Troubleshooting</h2>
<h3 id="common-issues">Common Issues</h3>
<ul>
    <li><strong>Not found</strong>: The Gateway URL in Resellerclub must end in <code>/pay</code>, with no slash after it.</li>
    <li><strong>Invalid request signature</strong>: <code>RC_PAYMENT_GATEWAY_KEY</code> is not the key shown in
        Resellerclub&#39;s gateway settings.</li>
    <li><strong>An internal error occurred</strong>: Usually a missing or wrong setting. Compare
        <code>wrangler kv key list --binding=kv --remote</code> and <code>wrangler secret list</code> with
        <a href="#configuration">Configuration</a>. They show names only. <code>wrangler tail</code> shows the exact reason.
        Values in <code>.dev.vars</code> or saved with <code>--local</code> are not used once deployed.</li>
    <li><strong>The webhook shows 400</strong>: The response says why. <code>Invalid signature</code> means the signing secret is not
        the one for that endpoint. <code>Unsupported event format</code> means the endpoint uses the Thin payload style: create a
        new one with Snapshot, and store its signing secret. Once you are live, events from your test endpoint always show
        400.</li>
    <li><strong>The card form could not be loaded</strong>: Check that the public key and the secret key come from the same
        Stripe account or sandbox.</li>
    <li><strong>The payment service is temporarily unavailable</strong>: Stripe refused the request or could not be reached. Check that
        the secret key is valid and has the permissions listed under <a href="#settings-and-secrets">Settings and secrets</a>.</li>
</ul>
<h3 id="debugging">Debugging</h3>
<ul>
    <li>Run <code>npm test</code> to run the tests. They use a mocked Stripe API and need no keys.</li>
    <li>Use <code>wrangler dev</code> for local testing and debugging.</li>
    <li>Use the Cloudflare dashboard&#39;s <strong>Worker Logs</strong> feature to view logs in real time if issues
        arise in production.</li>
</ul>
<h2 id="license">License</h2>
<p>This project is licensed under the MIT License. See the <a
        href="https://github.com/JamesShaver/stripepayments/blob/master/LICENSE">LICENSE</a> file for more
    details.</p>
