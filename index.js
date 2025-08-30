const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { google } = require('googleapis');
const crypto = require('crypto');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// Raw body parser for webhooks
app.use('/webhook', express.raw({ type: 'application/json' }));

// Gmail setup
const gmail = google.gmail('v1');
const auth = new google.auth.GoogleAuth({
  credentials: JSON.parse(process.env.GOOGLE_CREDENTIALS),
  scopes: ['https://www.googleapis.com/auth/gmail.send']
});

// Logging system
const logs = [];
const log = (message, level = 'info') => {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, level, message };
  logs.push(logEntry);
  console.log(`[${timestamp}] ${level.toUpperCase()}: ${message}`);
  // Keep only last 100 logs
  if (logs.length > 100) logs.shift();
};

// Email sending function
async function sendFailureNotification(paymentData) {
  try {
    const authClient = await auth.getClient();
    google.options({ auth: authClient });

    const subject = `🚨 Payment Failed - Customer: ${paymentData.customer_name || paymentData.customer_id}`;
    
    const emailBody = `
Payment Failure Alert

Customer: ${paymentData.customer_name || 'Unknown'}
Customer ID: ${paymentData.customer_id}
Amount: $${(paymentData.amount / 100).toFixed(2)} ${paymentData.currency?.toUpperCase()}
Payment Method: ${paymentData.payment_method}
Failure Code: ${paymentData.failure_code}
Failure Message: ${paymentData.failure_message}
Invoice: ${paymentData.invoice_url || 'N/A'}

Time: ${new Date(paymentData.created * 1000).toLocaleString()}

Please follow up with the customer as needed.

---
Automated by Stripe Payment Monitor
    `.trim();

    const message = [
      `To: ${process.env.NOTIFICATION_EMAIL || 'your-email@example.com'}`,
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      emailBody
    ].join('\n');

    const encodedMessage = Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw: encodedMessage
      }
    });

    log(`Email notification sent for failed payment: ${paymentData.charge_id || paymentData.invoice_id}`);
  } catch (error) {
    log(`Failed to send email notification: ${error.message}`, 'error');
    throw error;
  }
}

// Extract payment failure data
function extractPaymentData(event) {
  const { type, data } = event;
  let paymentData = {};

  if (type === 'charge.failed') {
    const charge = data.object;
    paymentData = {
      charge_id: charge.id,
      customer_id: charge.customer,
      customer_name: charge.billing_details?.name,
      amount: charge.amount,
      currency: charge.currency,
      payment_method: charge.payment_method_details?.type || 'unknown',
      failure_code: charge.failure_code,
      failure_message: charge.failure_message,
      created: charge.created
    };
  } else if (type === 'invoice.payment_failed') {
    const invoice = data.object;
    paymentData = {
      invoice_id: invoice.id,
      customer_id: invoice.customer,
      customer_name: invoice.customer_name,
      amount: invoice.amount_due,
      currency: invoice.currency,
      payment_method: 'subscription',
      failure_code: 'payment_failed',
      failure_message: 'Invoice payment failed',
      invoice_url: invoice.hosted_invoice_url,
      created: invoice.created
    };
  }

  return paymentData;
}

// Routes

// Status endpoint
app.get('/', (req, res) => {
  res.json({
    name: 'Stripe Payment Failure Monitor',
    status: 'active',
    uptime: process.uptime(),
    endpoints: {
      'GET /': 'This status page',
      'GET /health': 'Health check',
      'GET /logs': 'View recent logs', 
      'POST /test': 'Manual test run',
      'POST /webhook': 'Stripe webhook endpoint'
    }
  });
});

// Health check
app.get('/health', async (req, res) => {
  try {
    // Test Stripe connection
    await stripe.customers.list({ limit: 1 });
    
    // Test Gmail connection
    const authClient = await auth.getClient();
    
    res.json({
      status: 'healthy',
      stripe: 'connected',
      gmail: 'connected',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    log(`Health check failed: ${error.message}`, 'error');
    res.status(500).json({
      status: 'unhealthy',
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});

// View logs
app.get('/logs', (req, res) => {
  res.json({
    logs: logs.slice(-50), // Last 50 logs
    total: logs.length
  });
});

// Manual test
app.post('/test', async (req, res) => {
  try {
    log('Manual test triggered');
    
    // Send test email
    const testData = {
      customer_id: 'test_customer',
      customer_name: 'Test Customer',
      amount: 2999,
      currency: 'usd',
      payment_method: 'card',
      failure_code: 'card_declined',
      failure_message: 'Your card was declined.',
      created: Math.floor(Date.now() / 1000)
    };
    
    await sendFailureNotification(testData);
    
    res.json({
      success: true,
      message: 'Test notification sent successfully',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    log(`Test failed: ${error.message}`, 'error');
    res.status(500).json({
      success: false,
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});

// Stripe webhook endpoint
app.post('/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    // Verify webhook signature
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
    log(`Received Stripe webhook: ${event.type}`);
  } catch (err) {
    log(`Webhook signature verification failed: ${err.message}`, 'error');
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle payment failure events
  if (event.type === 'charge.failed' || event.type === 'invoice.payment_failed') {
    try {
      const paymentData = extractPaymentData(event);
      log(`Processing payment failure: ${paymentData.charge_id || paymentData.invoice_id}`);
      
      await sendFailureNotification(paymentData);
      
      log(`Successfully processed payment failure notification`);
    } catch (error) {
      log(`Error processing payment failure: ${error.message}`, 'error');
      return res.status(500).json({ error: 'Failed to process payment failure' });
    }
  }

  res.json({ received: true });
});

// Error handling middleware
app.use((error, req, res, next) => {
  log(`Unhandled error: ${error.message}`, 'error');
  res.status(500).json({
    error: 'Internal server error',
    message: error.message,
    timestamp: new Date().toISOString()
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  log(`Stripe Payment Failure Monitor started on port ${PORT}`);
});

module.exports = app;