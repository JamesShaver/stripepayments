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
wrangler kv key put --binding=kv --remote RC_CURRENCY "usd"
wrangler kv key put --binding=kv --remote RC_ALLOWED_REDIRECT_HOSTS "your-control-panel-domain.com"</pre>
<p>Secrets are stored as Worker secrets, never in KV. Each command asks for the value, so it doesn&#39;t end up in your
    shell history:</p>
<pre>wrangler secret put STRIPE_TEST_SECRET
wrangler secret put STRIPE_TEST_WEBHOOK_SECRET
wrangler secret put RC_PAYMENT_GATEWAY_KEY
wrangler secret put ALERT_WEBHOOK_URL   # optional</pre>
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
        mode, test or live, as <code>STRIPE_MODE</code>, and choose snapshot events if asked.</li>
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
<h3 id="5-local-development">5. Local Development</h3>
<p>To test your Cloudflare Worker locally, you can use <code>wrangler</code>&#39;s development mode:
    <code>wrangler dev</code>
</p>
<p>This will run your Worker locally on <code>http://127.0.0.1:8787</code> and allow you to test it before deploying,
    though you should expect the checksum to fail as it&#39;s not going through Resellerclub.</p>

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
<p>Settings, in KV storage. All are required:</p>
<ul>
    <li><code>STRIPE_MODE</code>: <code>test</code> or <code>live</code>. The Worker refuses to run if the Stripe keys don&#39;t match, and
        never reports a test payment as real while in <code>live</code> mode. Do not offer the gateway to real customers in
        <code>test</code> mode.</li>
    <li><code>STRIPE_TEST_PUBLIC</code>: Your Stripe public key.</li>
    <li><code>RC_CURRENCY</code>: The ISO currency code your Resellerclub selling amounts are in (e.g. <code>usd</code>). Resellerclub does
        not sign the currency, so only offer this gateway for that one currency.</li>
    <li><code>RC_ALLOWED_REDIRECT_HOSTS</code>: Comma-separated hostnames Resellerclub may redirect back to (your control panel / brand
        domain), without <code>https://</code>. Include the port if it isn&#39;t 443.</li>
</ul>
<p>Secrets, set with <code>wrangler secret put</code>:</p>
<ul>
    <li><code>STRIPE_TEST_SECRET</code>: Your Stripe secret or restricted key.</li>
    <li><code>STRIPE_TEST_WEBHOOK_SECRET</code>: The signing secret of your Stripe webhook endpoint.</li>
    <li><code>RC_PAYMENT_GATEWAY_KEY</code>: The Resellerclub payment gateway key.</li>
    <li><code>ALERT_WEBHOOK_URL</code>: (optional, recommended): A Slack-compatible incoming webhook URL that receives alerts. Alerts are always
        written to the Worker logs too.</li>
</ul>
<p>In <code>live</code> mode, the three Stripe values are read from <code>STRIPE_LIVE_PUBLIC</code>,
    <code>STRIPE_LIVE_SECRET</code> and <code>STRIPE_LIVE_WEBHOOK_SECRET</code> instead.</p>
<h2 id="alerts">Alerts</h2>
<p>Resellerclub is told about a payment by the customer&#39;s browser, so some situations need you to act:</p>
<ul>
    <li><code>paid_not_reported</code>: A customer paid but didn&#39;t return to Resellerclub within 15 minutes. Ask them to
        reopen their payment link within 7 days, which finishes the order without charging them again. Or approve that same
        transaction in Resellerclub yourself, or refund it. Don&#39;t add the funds separately: the customer could still
        finish the order and be credited twice.</li>
    <li><code>refunded_after_report</code>: A payment was refunded after Resellerclub was told it was paid. Reverse it in
        Resellerclub too.</li>
    <li><code>payment_disputed</code>: A customer disputed a payment.</li>
</ul>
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
    <li><strong>Invalid Checksum</strong>: If you&#39;re encountering an invalid checksum error, make sure the checksum
        generated by Resellerclub matches the expected checksum in your Worker. The MD5 hash must include the correct
        values in the correct order.</li>
    <li><strong>Payment Failures</strong>: If the payment fails in Stripe, ensure your Stripe API keys are correct and
        that your Stripe account is in test mode if you are testing.</li>
</ul>
<h3 id="debugging">Debugging</h3>
<ul>
    <li>Run <code>npm test</code> to run the tests. They use a mocked Stripe API and need no keys.</li>
    <li>For <code>wrangler dev</code>, put test secrets in a <code>.dev.vars</code> file, which git ignores.</li>
    <li>Use <code>wrangler dev</code> for local testing and debugging.</li>
    <li>Use the Cloudflare dashboard&#39;s <strong>Worker Logs</strong> feature to view logs in real time if issues
        arise in production.</li>
</ul>
<h2 id="license">License</h2>
<p>This project is licensed under the MIT License. See the <a
        href="https://github.com/JamesShaver/stripepayments/blob/master/LICENSE">LICENSE</a> file for more
    details.</p>
